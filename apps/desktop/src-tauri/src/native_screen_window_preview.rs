//! One DWM-composited frame from the selected HWND. WGC honours protected surfaces
//! and reads occluded GPU windows without asking their UI thread to paint.
use std::{
    error::Error,
    sync::mpsc,
    time::{Duration, Instant},
};
use windows::{
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem},
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        Imaging::SoftwareBitmap,
    },
    Storage::Streams::{Buffer, DataReader},
    Win32::{
        Foundation::{HMODULE, HWND, RPC_E_CHANGED_MODE},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::{D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11CreateDevice},
            Dxgi::IDXGIDevice,
        },
        System::WinRT::{
            Direct3D11::CreateDirect3D11DeviceFromDXGIDevice, Graphics::Capture::IGraphicsCaptureItemInterop,
            RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize,
        },
        UI::WindowsAndMessaging::GetWindowDisplayAffinity,
    },
    core::{IInspectable, Interface, factory},
};

const TIMEOUT: Duration = Duration::from_millis(1500);

struct Apartment(bool);
impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { RoUninitialize() };
        }
    }
}

pub(super) fn snapshot(id: u32) -> Result<image::RgbaImage, Box<dyn Error>> {
    let hwnd = HWND(id as usize as *mut _);
    let mut affinity = 0;
    if unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) }.is_ok() && affinity != 0 {
        return Err("This window is protected from capture.".into());
    }
    // WGC may release GPU objects asynchronously after its session and frame pool close.
    // Keep the MTA alive across blocking-pool worker lifetimes until process exit.
    static MTA: std::sync::OnceLock<Result<usize, String>> = std::sync::OnceLock::new();
    let _ = MTA
        .get_or_init(|| unsafe {
            windows::Win32::System::Com::CoIncrementMTAUsage()
                .map(|cookie| cookie.0 as usize)
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(String::as_str)?;
    let _apartment = match unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
        Ok(()) => Apartment(true),
        Err(e) if e.code() == RPC_E_CHANGED_MODE => Apartment(false),
        Err(e) => return Err(e.into()),
    };
    let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd)? };
    let size = item.Size()?;
    let pixels = u32::try_from(size.Width)?
        .checked_mul(u32::try_from(size.Height)?)
        .filter(|n| (1..=33_554_432).contains(n))
        .ok_or("Unsupported window dimensions.")?;
    let mut direct3d = None;
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut direct3d),
            None,
            None,
        )?;
    }
    let dxgi: IDXGIDevice = direct3d.ok_or("No graphics device is available.")?.cast()?;
    let device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &device,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    )?;
    let session = pool.CreateCaptureSession(&item)?;
    let (send, ready) = mpsc::sync_channel(1);
    let subscription = pool.FrameArrived(
        &TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |_, _| {
            let _ = send.try_send(());
            Ok(())
        }),
    )?;
    let result = (|| -> Result<_, Box<dyn Error>> {
        let _ = session.SetIsCursorCaptureEnabled(false);
        let deadline = Instant::now() + TIMEOUT;
        session.StartCapture()?;
        ready.recv_timeout(TIMEOUT)?;
        let frame = pool.TryGetNextFrame()?;
        if frame.ContentSize()? != size {
            return Err("The window changed size during preview.".into());
        }
        let copy = SoftwareBitmap::CreateCopyFromSurfaceAsync(&frame.Surface()?)?;
        // WinRT AsyncStatus::Started has discriminant zero. Bound GPU readback too.
        while copy.Status()?.0 == 0 {
            if Instant::now() >= deadline {
                let _ = copy.Cancel();
                return Err("The window preview timed out.".into());
            }
            std::thread::sleep(Duration::from_millis(3));
        }
        let bitmap = copy.GetResults()?;
        if bitmap.PixelWidth()? != size.Width || bitmap.PixelHeight()? != size.Height {
            return Err("The window changed size during preview.".into());
        }
        let buffer = Buffer::Create(pixels * 4)?;
        bitmap.CopyToBuffer(&buffer)?;
        let mut rgba = vec![0; (pixels * 4) as usize];
        DataReader::FromBuffer(&buffer)?.ReadBytes(&mut rgba)?;
        for pixel in rgba.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        Ok(image::RgbaImage::from_raw(size.Width as u32, size.Height as u32, rgba)
            .ok_or("The window returned invalid pixels.")?)
    })();
    let _ = pool.RemoveFrameArrived(subscription);
    let _ = session.Close();
    let _ = pool.Close();
    result
}
