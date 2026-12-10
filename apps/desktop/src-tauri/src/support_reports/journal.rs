use super::model::Runtime;
use super::{
    MAX_EVENTS,
    model::{Code, Event, Snapshot},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};
use uuid::Uuid;

#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Disk {
    recent: VecDeque<Event>,
    pending: Option<Snapshot>,
}

pub(super) struct Account {
    file: PathBuf,
    guard: Mutex<()>,
    pub sending: tokio::sync::Mutex<()>,
}
impl Account {
    fn new(file: PathBuf) -> Self {
        Self { file, guard: Mutex::new(()), sending: Default::default() }
    }
    fn load(&self) -> io::Result<Disk> {
        let f = match fs::File::open(&self.file) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Disk::default()),
            Err(e) => return Err(e),
        };
        let mut buf = Vec::new();
        f.take(48 * 1024 + 1).read_to_end(&mut buf)?;
        if buf.len() > 48 * 1024 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "oversized journal"));
        }
        let mut disk: Disk = serde_json::from_slice(&buf)?;
        disk.recent.drain(..disk.recent.len().saturating_sub(MAX_EVENTS));
        if disk.pending.as_ref().is_some_and(|p| !p.validate()) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid snapshot"));
        }
        Ok(disk)
    }
    fn save(&self, disk: &Disk) -> io::Result<()> {
        let dir = self.file.parent().ok_or(io::ErrorKind::InvalidInput)?;
        fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(file.as_file_mut(), disk)?;
        file.flush()?;
        file.as_file().sync_data()?;
        file.persist(&self.file)?;
        Ok(())
    }
    fn change<R>(&self, action: impl FnOnce(&mut Disk) -> io::Result<R>) -> io::Result<R> {
        let _guard = self.guard.lock().unwrap_or_else(|err| err.into_inner());
        let mut disk = self.load()?;
        let result = action(&mut disk)?;
        self.save(&disk)?;
        Ok(result)
    }
    fn record(&self, event: Event) {
        if self
            .change(|disk| {
                if disk.recent.len() >= MAX_EVENTS {
                    disk.recent.pop_front();
                }
                disk.recent.push_back(event);
                Ok(())
            })
            .is_err()
        {
            tracing::debug!("The local diagnostic journal could not be updated");
        }
    }
    fn try_panic(&self) {
        // A panic may interrupt this same journal. Neither ownership nor the file mutex may block here.
        let Ok(_guard) = self.guard.try_lock() else { return };
        let Ok(mut disk) = self.load() else { return };
        if disk.recent.len() >= MAX_EVENTS {
            disk.recent.pop_front();
        }
        disk.recent.push_back(Event::new(Code::Runtime(Runtime::Panic)));
        let _ = self.save(&disk);
    }
    pub fn prepare(&self, version: String) -> io::Result<Snapshot> {
        self.change(|disk| {
            if let Some(pending) = &disk.pending {
                return Ok(pending.clone());
            }
            let snapshot = Snapshot::new(version, disk.recent.drain(..).collect());
            if !snapshot.validate() || serde_json::to_vec(&snapshot)?.len() > 12 * 1024 {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid diagnostic snapshot"));
            }
            disk.pending = Some(snapshot.clone());
            Ok(snapshot)
        })
    }
    pub fn acknowledge(&self, id: Uuid) -> io::Result<()> {
        self.change(|disk| {
            if disk.pending.as_ref().is_some_and(|p| p.submission_id == id) {
                disk.pending = None;
            }
            Ok(())
        })
    }
}

#[derive(Clone, Default)]
pub(crate) struct Recorder(Option<Arc<Account>>);
impl Recorder {
    #[cfg(test)]
    pub(crate) fn capture_for_test(root: &Path) -> (Self, impl FnOnce() -> serde_json::Value) {
        let reports = Reports::new(root);
        reports.bind(Some(1), "fixture", Some("fixture-login"));
        let owner = reports.scoped(1).unwrap();
        (reports.recorder(), move || serde_json::to_value(owner.load().unwrap().recent).unwrap())
    }

    pub fn event(&self, event: Event) {
        if let Some(account) = &self.0 {
            account.record(event);
        }
    }
    pub fn code(&self, code: Code) {
        self.event(Event::new(code));
    }
}
#[derive(Default)]
struct Bindings {
    current: Option<(u64, Arc<Account>)>,
    by_key: HashMap<String, Weak<Account>>,
}
pub(crate) struct Reports {
    root: PathBuf,
    aliases: Mutex<Option<VecDeque<(String, String)>>>,
    bindings: Mutex<Bindings>,
}
impl Reports {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self { root: root.as_ref().to_owned(), aliases: Default::default(), bindings: Default::default() }
    }
    fn aliases(&self) -> std::sync::MutexGuard<'_, Option<VecDeque<(String, String)>>> {
        let mut cache = self.aliases.lock().unwrap_or_else(|e| e.into_inner());
        cache.get_or_insert_with(|| {
            let mut data = Vec::new();
            let entries: Option<VecDeque<(String, String)>> =
                fs::File::open(self.root.join("rotations.json")).ok().and_then(|f| {
                    f.take(24 * 1024).read_to_end(&mut data).ok()?;
                    serde_json::from_slice(&data).ok()
                });
            entries
                .filter(|entries| {
                    entries.len() <= 128
                        && entries.iter().all(|(a, b)| {
                            [a, b].iter().all(|v| v.len() == 64 && v.bytes().all(|c| c.is_ascii_hexdigit()))
                        })
                })
                .unwrap_or_default()
        });
        cache
    }
    pub fn rotate(&self, previous: &str, next: &str) {
        if previous == next {
            return;
        }
        // These are already credential fingerprints produced by StoredLogin, never raw tokens.
        let mut aliases = self.aliases();
        let entries = aliases.as_mut().expect("initialized");
        let canonical =
            entries.iter().rev().find(|(k, _)| k == previous).map_or(previous, |(_, c)| c).to_owned();
        entries.retain(|(k, _)| k != next);
        entries.push_back((next.to_owned(), canonical));
        while entries.len() > 128 {
            entries.pop_front();
        }
        let persist = || -> io::Result<()> {
            fs::create_dir_all(&self.root)?;
            let mut temp = tempfile::NamedTempFile::new_in(&self.root)?;
            serde_json::to_writer(temp.as_file_mut(), entries)?;
            temp.as_file().sync_data()?;
            temp.persist(self.root.join("rotations.json"))?;
            Ok(())
        };
        let _ = persist();
    }
    pub fn try_panic(&self) {
        let account = self.bindings.try_lock().ok().and_then(|b| b.current.as_ref().map(|(_, a)| a.clone()));
        if let Some(account) = account {
            account.try_panic();
        }
    }
    pub fn bind(&self, revision: Option<u64>, origin: &str, login: Option<&str>) {
        let mut b = self.bindings.lock().unwrap_or_else(|err| err.into_inner());
        b.current = revision.zip(login).map(|(rev, login)| {
            let aliases = self.aliases();
            let canonical = aliases
                .as_ref()
                .and_then(|v| v.iter().rev().find(|(k, _)| k == login))
                .map_or(login, |(_, id)| id);
            let key = copilot_client::data_cache::namespace(origin, canonical, None);
            drop(aliases);
            let account = b.by_key.get(&key).and_then(Weak::upgrade).unwrap_or_else(|| {
                b.by_key.retain(|_, v| v.strong_count() > 0);
                let account = Arc::new(Account::new(self.root.join(format!("{key}.json"))));
                b.by_key.insert(key, Arc::downgrade(&account));
                account
            });
            (rev, account)
        });
    }
    pub fn recorder(&self) -> Recorder {
        Recorder(
            self.bindings.lock().unwrap_or_else(|e| e.into_inner()).current.as_ref().map(|(_, a)| a.clone()),
        )
    }
    pub fn recorder_for_revision(&self, revision: u64) -> Recorder {
        Recorder(self.scoped(revision))
    }
    pub(super) fn scoped(&self, rev: u64) -> Option<Arc<Account>> {
        self.bindings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .current
            .as_ref()
            .filter(|(id, _)| *id == rev)
            .map(|(_, a)| a.clone())
    }
}
