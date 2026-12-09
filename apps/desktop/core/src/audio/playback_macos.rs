use super::{ReadingControl, Voice};
use std::ffi::{CStr, CString, c_char, c_void};
use std::ptr::NonNull;

type ControlFn = unsafe extern "C" fn(*const c_void, *mut bool, *mut f32) -> bool;

unsafe extern "C" {
    fn copilot_audio_free(value: *mut c_char);
    fn coruby_playback_voices() -> *mut c_char;
    fn coruby_playback_speak(
        uid: *const c_char,
        text: *const c_char,
        voice: *const c_char,
        control: ControlFn,
        context: *const c_void,
    ) -> *mut c_char;
    fn coruby_playback_pcm(
        uid: *const c_char,
        pcm: *const i16,
        count: usize,
        sample_rate: u32,
        control: ControlFn,
        context: *const c_void,
    ) -> *mut c_char;
    fn coruby_helper_open(uid: *const c_char, failure: *mut *mut c_char) -> *mut c_void;
    fn coruby_helper_push(handle: *mut c_void, pcm: *const i16, count: usize) -> *mut c_char;
    fn coruby_helper_close(handle: *mut c_void);
}

fn device_uid(output: &str) -> Result<CString, String> {
    output
        .strip_prefix("coreaudio:")
        .filter(|uid| !uid.is_empty())
        .and_then(|uid| CString::new(uid).ok())
        .ok_or_else(|| "Choose a connected playback output in Live audio.".into())
}

unsafe fn take_string(raw: *mut c_char) -> Option<String> {
    NonNull::new(raw).map(|ptr| {
        // The native bridge transfers its NUL-terminated allocation to this caller.
        let value = unsafe { CStr::from_ptr(ptr.as_ptr()) }.to_string_lossy().into_owned();
        unsafe { copilot_audio_free(ptr.as_ptr()) };
        value
    })
}

pub fn voices() -> Result<Vec<Voice>, String> {
    let json = unsafe { take_string(coruby_playback_voices()) }.ok_or("Could not list installed voices.")?;
    serde_json::from_str(&json).map_err(|error| error.to_string())
}

unsafe extern "C" fn read_control(context: *const c_void, paused: *mut bool, rate: *mut f32) -> bool {
    // Only the blocking native worker borrows this handle and its stack outputs.
    let control = unsafe { &*context.cast::<ReadingControl>() };
    unsafe {
        *paused = control.paused();
        *rate = control.rate();
    }
    !control.cancelled()
}

pub fn speak(output: &str, text: &str, voice: &str, control: &ReadingControl) -> Result<(), String> {
    let uid = device_uid(output)?;
    let text = CString::new(text).map_err(|_| "The answer contains an invalid character.")?;
    let voice = CString::new(voice).map_err(|_| "Invalid voice.")?;
    if control.cancelled() {
        return Ok(());
    }
    let failure = unsafe {
        coruby_playback_speak(
            uid.as_ptr(),
            text.as_ptr(),
            voice.as_ptr(),
            read_control,
            std::ptr::from_ref(control).cast(),
        )
    };
    unsafe { take_string(failure) }.map_or(Ok(()), Err)
}

pub fn play_pcm(output: &str, pcm: &[i16], sample_rate: u32, control: &ReadingControl) -> Result<(), String> {
    if !(8_000..=192_000).contains(&sample_rate) {
        return Err("The voice supplied an unsupported sample rate.".into());
    }
    if control.cancelled() || pcm.is_empty() {
        return Ok(());
    }
    let uid = device_uid(output)?;
    let failure = unsafe {
        coruby_playback_pcm(
            uid.as_ptr(),
            pcm.as_ptr(),
            pcm.len(),
            sample_rate,
            read_control,
            std::ptr::from_ref(control).cast(),
        )
    };
    unsafe { take_string(failure) }.map_or(Ok(()), Err)
}

pub struct HelperOutput(NonNull<c_void>);
// Audio engine operations (including close) run on the handle's private serial queue.
unsafe impl Send for HelperOutput {}

impl HelperOutput {
    pub fn open(output: &str) -> Result<Self, String> {
        let uid = device_uid(output)?;
        let mut failure = std::ptr::null_mut();
        let handle = unsafe { coruby_helper_open(uid.as_ptr(), &mut failure) };
        NonNull::new(handle).map(Self).ok_or_else(|| {
            unsafe { take_string(failure) }.unwrap_or_else(|| "Could not open the selected output.".into())
        })
    }

    pub fn push(&mut self, pcm: &[i16]) -> Result<(), String> {
        if pcm.len() > 24_000 {
            return Err("Assistant audio exceeded one second per packet.".into());
        }
        let failure = unsafe { coruby_helper_push(self.0.as_ptr(), pcm.as_ptr(), pcm.len()) };
        unsafe { take_string(failure) }.map_or(Ok(()), Err)
    }
}

impl Drop for HelperOutput {
    fn drop(&mut self) {
        unsafe { coruby_helper_close(self.0.as_ptr()) };
    }
}
