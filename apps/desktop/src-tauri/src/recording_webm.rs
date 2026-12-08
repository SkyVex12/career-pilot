//! Chromium's streaming WebM starts with Segment Info but omits Duration. Its explicitly
//! encoded 1 ms TimestampScale is the Matroska default. The two elements occupy exactly
//! seven bytes, so finalizing Duration preserves every cluster, cue offset and file size.
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
};

pub(crate) const PROBE: usize = 1024;
const DEFAULT_SCALE: &[u8] = &[0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40];

fn vint(bytes: &[u8], is_id: bool) -> Option<(u64, usize)> {
    let first = *bytes.first()?;
    let width = first.leading_zeros() as usize + 1;
    if width > if is_id { 4 } else { 8 } || width > bytes.len() {
        return None;
    }
    let mut value = u64::from(if is_id { first } else { first ^ (0x80 >> (width - 1)) });
    for byte in &bytes[1..width] {
        value = (value << 8) | u64::from(*byte);
    }
    Some((value, width))
}

fn element(bytes: &[u8]) -> Option<(u64, u64, usize)> {
    let (id, key) = vint(bytes, true)?;
    let (size, width) = vint(&bytes[key..], false)?;
    Some((id, size, key + width))
}

fn scale_offset(bytes: &[u8]) -> Option<usize> {
    let (0x1a45dfa3, len, header) = element(bytes)? else {
        return None;
    };
    let segment = header.checked_add(usize::try_from(len).ok()?)?;
    let (0x18538067, _, header) = element(bytes.get(segment..)?)? else {
        return None;
    };
    let info = segment + header;
    let (0x1549a966, len, header) = element(bytes.get(info..)?)? else {
        return None;
    };
    let start = info + header;
    let children = bytes.get(start..start.checked_add(usize::try_from(len).ok()?)?)?;
    let mut cursor = 0;
    let mut offset = None;
    while cursor < children.len() {
        let (id, len, header) = element(&children[cursor..])?;
        let end = (cursor + header).checked_add(usize::try_from(len).ok()?)?;
        let child = children.get(cursor..end)?;
        // A different timing scale, existing duration or a CRC-protected header is left intact.
        match id {
            0x2ad7b1 if offset.is_none() && child == DEFAULT_SCALE => offset = Some(start + cursor),
            0x2ad7b1 | 0x4489 | 0xbf => return None,
            _ => {}
        }
        cursor = end;
    }
    offset
}

pub(crate) fn duration_patch(file: &mut File, ms: u64) -> io::Result<Option<(u64, [u8; 7])>> {
    if ms == 0 {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(0))?;
    let mut header = Vec::with_capacity(PROBE);
    file.take(PROBE as u64).read_to_end(&mut header)?;
    Ok(scale_offset(&header).map(|offset| {
        let mut bytes = [0x44, 0x89, 0x84, 0, 0, 0, 0];
        bytes[3..].copy_from_slice(&(ms as f32).to_be_bytes());
        (offset as u64, bytes)
    }))
}

pub(crate) fn finish(file: &mut File, duration: u64) -> io::Result<()> {
    if let Some((offset, bytes)) = duration_patch(file, duration)? {
        file.seek(SeekFrom::Start(offset))?;
        file.write_all(&bytes)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duration_is_patched_once_without_moving_media_or_overwriting_custom_timescales() {
        let mut file = tempfile::tempfile().unwrap();
        let mut raw =
            vec![0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff, 0x15, 0x49, 0xa9, 0x66, 0x87];
        raw.extend(DEFAULT_SCALE);
        raw.extend(b"media");
        file.write_all(&raw).unwrap();
        assert_eq!(scale_offset(&raw), Some(15));
        finish(&mut file, 125_000).unwrap();
        assert!(duration_patch(&mut file, 2).unwrap().is_none());
        file.seek(SeekFrom::Start(0)).unwrap();
        let mut actual = vec![];
        file.read_to_end(&mut actual).unwrap();
        assert_eq!(&actual[..15], &raw[..15]);
        assert_eq!(&actual[15..18], &[0x44, 0x89, 0x84]);
        assert_eq!(&actual[18..22], &125_000f32.to_be_bytes());
        assert_eq!(&actual[22..], b"media");
        raw[21] = 0x41;
        assert!(scale_offset(&raw).is_none());
        for len in 0..22 {
            assert!(scale_offset(&raw[..len]).is_none());
        }
    }
}
