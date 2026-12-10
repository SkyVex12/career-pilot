//! Encode the selected capture for IPC. Screen text uses lossless RGB; photographs and
//! sources needing a resize use the Windows 4:4:4 JPEG codec. MediaRecorder encodes the file.
use image::{ImageEncoder, RgbImage, RgbaImage, buffer::ConvertBuffer, codecs::png};
use windows::{
    Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        Graphics::Imaging::{
            CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR,
            GUID_WICPixelFormat32bppRGBA, IWICBitmapSource, IWICImagingFactory, WICBitmapEncoderNoCache,
            WICBitmapInterpolationModeFant, WICConvertBitmapSource, WICJpegYCrCbSubsampling420,
            WICJpegYCrCbSubsampling444, WICJpegYCrCbSubsamplingOption, WICRect,
        },
        System::{
            Com::{
                CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
                STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
                StructuredStorage::{CreateStreamOnHGlobal, PROPBAG2},
            },
            Variant::VARIANT,
        },
    },
    core::{Interface, PWSTR, w},
};

fn dimensions(width: u32, height: u32) -> Result<(u32, u32), String> {
    if width < 2 || height < 2 {
        return Err("The selected source is too small to record.".into());
    }
    let (long, short) = (3840., 2160.);
    let (max_w, max_h) = if width >= height { (long, short) } else { (short, long) };
    let scale = 1.0_f64.min(max_w / f64::from(width)).min(max_h / f64::from(height));
    let even = |dimension| ((dimension * scale) as u32 & !1).max(2);
    Ok((even(f64::from(width)), even(f64::from(height))))
}

// Sample neighbouring RGB pairs across the whole frame. Flat UI backgrounds compress well;
// camera feeds and movies are better served by JPEG. This scan never changes output geometry.
fn flat_ui(image: &RgbaImage) -> bool {
    let (w, h) = (image.width() as usize, image.height() as usize);
    if w < 2 || h == 0 {
        return false;
    }
    let bytes = image.as_raw();
    let mut flat = 0;
    let mut sampled = 0;
    for y in (0..h).step_by((h / 32).max(1)) {
        for x in (0..w - 1).step_by((w / 97).max(1)) {
            let i = (y * w + x) * 4;
            flat += usize::from(bytes[i..i + 3] == bytes[i + 4..i + 7]);
            sampled += 1;
        }
    }
    flat * 100 >= sampled * 68
}

fn lossless_ui(image: &RgbaImage, width: u32, height: u32) -> Result<Vec<u8>, String> {
    // GDI alpha belongs to the source surface, not the visible color of the displayed desktop.
    let rgb: RgbImage = image.convert();
    let rgb = if rgb.dimensions() == (width, height) {
        rgb
    } else {
        image::imageops::crop_imm(&rgb, 0, 0, width, height).to_image()
    };
    let mut bytes = Vec::new();
    png::PngEncoder::new_with_quality(&mut bytes, png::CompressionType::Fast, png::FilterType::Sub)
        .write_image(rgb.as_raw(), width, height, image::ExtendedColorType::Rgb8)
        .map_err(|e| e.to_string())?;
    Ok(bytes)
}

struct Apartment(bool);
impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

pub(super) struct Encoder {
    factory: IWICImagingFactory,
    // Keep the worker's apartment alive until after the factory has been released.
    _apartment: Apartment,
}

impl Encoder {
    pub(super) fn new() -> Result<Self, String> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let apartment = if hr.is_ok() {
            Apartment(true)
        } else if hr == RPC_E_CHANGED_MODE {
            Apartment(false)
        } else {
            return Err(hr.message());
        };
        let factory = unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| e.to_string())?;
        Ok(Self { factory, _apartment: apartment })
    }

    pub(super) fn encode(&self, image: &RgbaImage) -> Result<(Vec<u8>, u32, u32), String> {
        let (width, height) = dimensions(image.width(), image.height())?;
        let native_size = image.width() - width <= 1 && image.height() - height <= 1;
        let bytes = if native_size && flat_ui(image) {
            lossless_ui(image, width, height)?
        } else {
            self.jpeg(image, width, height, 0.95, WICJpegYCrCbSubsampling444).map_err(|e| e.to_string())?
        };
        Ok((bytes, width, height))
    }

    pub(super) fn encode_share(
        &self,
        image: &RgbaImage,
        max_height: u32,
    ) -> Result<(Vec<u8>, u32, u32), String> {
        let (w, h) = image.dimensions();
        if w == 0 || h == 0 {
            return Err("The capture source has no pixels.".into());
        }
        let scale = 1.0_f64
            .min(f64::from(max_height * 16 / 9) / f64::from(w))
            .min(f64::from(max_height) / f64::from(h));
        let width = ((f64::from(w) * scale).round() as u32).max(1);
        let height = ((f64::from(h) * scale).round() as u32).max(1);
        for (quality, subsampling) in [(0.95, WICJpegYCrCbSubsampling444), (0.75, WICJpegYCrCbSubsampling420)]
        {
            let bytes = self.jpeg(image, width, height, quality, subsampling).map_err(|e| e.to_string())?;
            if bytes.len() <= crate::native_screen::MAX_JPEG {
                return Ok((bytes, width, height));
            }
        }
        Err("This screen frame is too large for the capture bridge.".into())
    }

    fn jpeg(
        &self,
        image: &RgbaImage,
        width: u32,
        height: u32,
        quality: f32,
        subsampling: WICJpegYCrCbSubsamplingOption,
    ) -> windows::core::Result<Vec<u8>> {
        // The image owns the source buffer for the entire synchronous WIC conversion.
        unsafe {
            let source = self.factory.CreateBitmapFromMemory(
                image.width(),
                image.height(),
                &GUID_WICPixelFormat32bppRGBA,
                image.width() * 4,
                image.as_raw(),
            )?;
            let source: IWICBitmapSource = if image.dimensions() == (width, height) {
                source.cast()?
            } else if image.width() - width <= 1 && image.height() - height <= 1 {
                // Odd-sized HWNDs are common. Crop one edge pixel for video codecs instead
                // of resampling every glyph simply to round the dimensions to even numbers.
                let clipper = self.factory.CreateBitmapClipper()?;
                clipper.Initialize(
                    &source,
                    &WICRect { X: 0, Y: 0, Width: width as i32, Height: height as i32 },
                )?;
                clipper.cast()?
            } else {
                let scaler = self.factory.CreateBitmapScaler()?;
                scaler.Initialize(&source, width, height, WICBitmapInterpolationModeFant)?;
                scaler.cast()?
            };
            let bgr = WICConvertBitmapSource(&GUID_WICPixelFormat24bppBGR, &source)?;
            let stream = CreateStreamOnHGlobal(Default::default(), true)?;
            let encoder = self.factory.CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())?;
            encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
            let (mut frame, mut options) = (None, None);
            encoder.CreateNewFrame(&mut frame, &mut options)?;
            let frame = frame.ok_or(windows::core::Error::empty())?;
            let options = options.ok_or(windows::core::Error::empty())?;
            let properties = [
                PROPBAG2 { pstrName: PWSTR(w!("ImageQuality").as_ptr().cast_mut()), ..Default::default() },
                PROPBAG2 {
                    pstrName: PWSTR(w!("JpegYCrCbSubsampling").as_ptr().cast_mut()),
                    ..Default::default()
                },
            ];
            let values = [VARIANT::from(quality), VARIANT::from(subsampling.0 as u8)];
            options.Write(properties.len() as u32, properties.as_ptr(), values.as_ptr())?;
            frame.Initialize(&options)?;
            frame.SetSize(width, height)?;
            let mut format = GUID_WICPixelFormat24bppBGR;
            frame.SetPixelFormat(&mut format)?;
            frame.WriteSource(&bgr, std::ptr::null())?;
            frame.Commit()?;
            encoder.Commit()?;

            let mut stat = STATSTG::default();
            stream.Stat(&mut stat, STATFLAG_NONAME)?;
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut jpeg = vec![0; stat.cbSize as usize];
            let mut read = 0;
            stream.Read(jpeg.as_mut_ptr().cast(), jpeg.len() as u32, Some(&mut read)).ok()?;
            jpeg.truncate(read as usize);
            Ok(jpeg)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn preserves_display_geometry_within_an_oriented_uhd_budget() {
        for (input, expected) in [
            ((2560, 1440), (2560, 1440)),
            ((1440, 2560), (1440, 2560)),
            ((5120, 1440), (3840, 1080)),
            ((2160, 3840), (2160, 3840)),
            ((2880, 5120), (2160, 3840)),
            ((5120, 2880), (3840, 2160)),
            ((1201, 701), (1200, 700)),
        ] {
            assert_eq!(dimensions(input.0, input.1).unwrap(), expected);
        }
        assert!(dimensions(1, 50).is_err());
    }

    #[test]
    fn flat_ui_preserves_opaque_pixel_color_exactly_on_one_pixel_strokes() {
        let mut input = RgbaImage::from_pixel(2561, 1441, Rgba([245, 245, 245, 255]));
        for y in 128..192 {
            for x in (512..768).step_by(2) {
                input.put_pixel(x, y, Rgba([185, 0, 40, 0]));
            }
        }
        let encoder = Encoder::new().unwrap();
        let (bytes, width, height) = encoder.encode(&input).unwrap();
        assert_eq!(image::guess_format(&bytes).unwrap(), image::ImageFormat::Png);
        assert_eq!((width, height), (2560, 1440));
        let decoded = image::load_from_memory(&bytes).unwrap().into_rgb8();
        assert_eq!(decoded.dimensions(), (width, height));
        for x in 520..760 {
            let target = input.get_pixel(x, 155);
            let actual = decoded.get_pixel(x, 155);
            for channel in 0..3 {
                assert_eq!(target[channel], actual[channel], "pixel {x}, {channel}");
            }
        }
        // A text-focused screen needs only a small binary transfer despite its native dimensions.
        assert!(bytes.len() < 300_000);
    }
    #[test]
    fn moving_photographic_surfaces_use_the_full_chroma_jpeg_path() {
        let pixels = RgbaImage::from_fn(320, 180, |x, y| {
            Rgba([(x * 11 + y * 5) as u8, (x + y * 5) as u8, (x * 13 + y) as u8, 255])
        });
        let (bytes, w, h) = Encoder::new().unwrap().encode(&pixels).unwrap();
        assert_eq!(image::guess_format(&bytes).unwrap(), image::ImageFormat::Jpeg);
        assert_eq!((w, h), pixels.dimensions());
    }

    #[test]
    fn noisy_uhd_screen_shares_fit_the_binary_bridge_without_downscaling() {
        let mut random = 0x194c_e861_u32;
        let image = RgbaImage::from_fn(3840, 2160, |_, _| {
            random ^= random << 13;
            random ^= random >> 17;
            random ^= random << 5;
            let [r, g, b, _] = random.to_le_bytes();
            Rgba([r, g, b, 255])
        });
        let encoder = Encoder::new().unwrap();
        let budget = crate::native_screen::MAX_JPEG;
        assert!(encoder.jpeg(&image, 3840, 2160, 0.95, WICJpegYCrCbSubsampling444).unwrap().len() > budget);
        let (bytes, w, h) = encoder.encode_share(&image, 2160).unwrap();
        assert!(bytes.len() <= budget);
        assert_eq!((w, h), image.dimensions());
    }
}
