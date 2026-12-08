//! Serve the selected account's local media to the History webview. Range reads let the player
//! start and seek in long recordings without copying the file into JavaScript or opening a port.
use crate::{AppState, local_recording::saved_clip};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
};
use tauri::{
    Manager, UriSchemeContext, UriSchemeResponder, Wry,
    http::{Method, Request, Response, StatusCode, header},
};
use uuid::Uuid;

const MAX_READ: u64 = 2 * 1024 * 1024;

fn empty(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).header(header::CACHE_CONTROL, "no-store").body(Vec::new()).unwrap()
}

fn recording_ids(path: &str) -> Option<(Uuid, Uuid)> {
    let (session, clip) = path.strip_prefix('/')?.split_once('/')?;
    Some((session.parse().ok()?, clip.parse().ok()?))
}

/// A single inclusive HTTP byte range. Browsers use open-ended ranges for playback and
/// may ask for the tail before seeking. Cap each reply, even for an unbounded request.
fn byte_range(header: &str, size: u64) -> Option<(u64, u64)> {
    let (start, end) = header.trim().strip_prefix("bytes=")?.split_once('-')?;
    if size == 0 {
        return None;
    }
    let (start, end) = if start.is_empty() {
        let suffix = end.parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        (size.saturating_sub(suffix), size - 1)
    } else {
        let start = start.parse::<u64>().ok()?;
        let end = if end.is_empty() { size - 1 } else { end.parse::<u64>().ok()?.min(size - 1) };
        (start, end)
    };
    (start <= end).then_some((start, end.min(start.saturating_add(MAX_READ - 1))))
}

fn serve_file(
    file: &mut File,
    mime: &str,
    duration_ms: u64,
    request: &Request<Vec<u8>>,
) -> std::io::Result<Response<Vec<u8>>> {
    let size = file.metadata()?.len();
    let head = request.method() == Method::HEAD;
    let mut response = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_TYPE, mime)
        .header("X-Content-Type-Options", "nosniff");
    let (start, length) = if let Some(range) = request.headers().get(header::RANGE) {
        let Some((start, end)) = range.to_str().ok().and_then(|value| byte_range(value, size)) else {
            return Ok(response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Vec::new())
                .unwrap());
        };
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
        (start, end - start + 1)
    } else if !head && size > MAX_READ {
        // Custom protocol responses are buffered by the webview. Advertise the remainder so
        // that a media client starting without a Range can continue with its next byte range.
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes 0-{}/{size}", MAX_READ - 1));
        (0, MAX_READ)
    } else {
        (0, size)
    };
    let mut body = Vec::new();
    if !head {
        body.resize(length as usize, 0);
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut body)?;
        if start < crate::recording_webm::PROBE as u64
            && mime.ends_with("/webm")
            && let Some((offset, bytes)) = crate::recording_webm::duration_patch(file, duration_ms)?
        {
            // Older recordings can gain a finite timeline in History without changing the file.
            for (index, value) in bytes.into_iter().enumerate() {
                if let Some(relative) = (offset + index as u64).checked_sub(start)
                    && let Some(slot) = body.get_mut(relative as usize)
                {
                    *slot = value;
                }
            }
        }
    }
    Ok(response.header(header::CONTENT_LENGTH, length).body(body).unwrap())
}

pub(crate) fn handle(ctx: UriSchemeContext<'_, Wry>, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    if ctx.webview_label() != "main" {
        responder.respond(empty(StatusCode::FORBIDDEN));
        return;
    }
    if req.method() != Method::GET && req.method() != Method::HEAD {
        responder.respond(empty(StatusCode::METHOD_NOT_ALLOWED));
        return;
    }
    let Some((session, id)) = recording_ids(req.uri().path()) else {
        responder.respond(empty(StatusCode::NOT_FOUND));
        return;
    };
    let Some(main) = ctx.app_handle().get_webview_window("main") else {
        responder.respond(empty(StatusCode::NOT_FOUND));
        return;
    };
    tauri::async_runtime::spawn(async move {
        let state = main.state::<AppState>();
        let Ok(clip) = saved_clip(&main, &state, session, id).await else {
            responder.respond(empty(StatusCode::NOT_FOUND));
            return;
        };
        let result = tauri::async_runtime::spawn_blocking(move || {
            let mut file = File::open(clip.path)?;
            serve_file(&mut file, clip.mime, clip.duration_ms, &req)
        })
        .await;
        // A late range response from a previous workspace must not supply any of its bytes.
        let current = state.startup_credits.active_revision() == Some(clip.revision)
            && state.settings.lock().unwrap().profile == clip.profile;
        let response = match result {
            Ok(Ok(bytes)) if current => bytes,
            _ => empty(StatusCode::NOT_FOUND),
        };
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn only_session_and_recording_ids_are_accepted() {
        let (s, id) = (Uuid::now_v7(), Uuid::now_v7());
        assert_eq!(recording_ids(&format!("/{s}/{id}")), Some((s, id)));
        for path in [
            format!("/{s}/../{id}"),
            format!("/{s}/{id}/screen.webm"),
            format!("/{s}%2F{id}"),
            "/screen.webm".into(),
        ] {
            assert_eq!(recording_ids(&path), None);
        }
    }

    #[test]
    fn an_old_webm_exposes_its_saved_duration_even_across_split_ranges() {
        let mut file = tempfile::tempfile().unwrap();
        let header = [
            0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff, 0x15, 0x49, 0xa9, 0x66, 0x87, 0x2a,
            0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40,
        ];
        file.write_all(&header).unwrap();
        let mut player_bytes = Vec::new();
        for range in ["bytes=0-16", "bytes=17-"] {
            let request = Request::builder().header(header::RANGE, range).body(vec![]).unwrap();
            player_bytes.extend(serve_file(&mut file, "video/webm", 65_000, &request).unwrap().into_body());
        }
        assert_eq!(&player_bytes[..15], &header[..15]);
        assert_eq!(&player_bytes[15..18], &[0x44, 0x89, 0x84]);
        assert_eq!(&player_bytes[18..22], &65_000f32.to_be_bytes());
        file.seek(SeekFrom::Start(0)).unwrap();
        let mut disk = Vec::new();
        file.read_to_end(&mut disk).unwrap();
        assert_eq!(disk, header);
    }

    #[test]
    fn media_ranges_are_seekable_bounded_and_have_the_real_mime() {
        let mut file = tempfile::tempfile().unwrap();
        let size = MAX_READ + 8192;
        file.set_len(size).unwrap();
        file.seek(SeekFrom::End(-4)).unwrap();
        file.write_all(b"tail").unwrap();
        let get = |range: &str| Request::builder().header(header::RANGE, range).body(vec![]).unwrap();
        let first = serve_file(&mut file, "video/webm", 0, &get("bytes=0-")).unwrap();
        assert_eq!(first.status(), 206);
        assert_eq!(first.headers()[header::CONTENT_TYPE], "video/webm");
        assert_eq!(first.body().len() as u64, MAX_READ);
        assert_eq!(first.headers()[header::CONTENT_RANGE], format!("bytes 0-{}/{size}", MAX_READ - 1));
        let last = serve_file(&mut file, "audio/mp4", 0, &get("bytes=-4")).unwrap();
        assert_eq!(last.body(), b"tail");
        assert_eq!(last.headers()[header::CONTENT_TYPE], "audio/mp4");
        let head = Request::builder().method(Method::HEAD).body(vec![]).unwrap();
        let info = serve_file(&mut file, "video/mp4", 0, &head).unwrap();
        assert!(info.body().is_empty());
        assert_eq!(info.status(), 200);
        assert_eq!(info.headers()[header::CONTENT_LENGTH], size.to_string());
        for bad in [format!("bytes={size}-"), "bytes=6-3".into(), "bytes=-0".into(), "bytes=0-1,8-9".into()] {
            let reply = serve_file(&mut file, "video/webm", 0, &get(&bad)).unwrap();
            assert_eq!(reply.status(), 416);
            assert_eq!(reply.headers()[header::CONTENT_RANGE], format!("bytes */{size}"));
        }
        assert_eq!(byte_range("bytes=10-99", 30), Some((10, 29)));
    }
}
