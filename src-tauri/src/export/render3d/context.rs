use crate::error::{VektorError, VektorResult};
use std::sync::OnceLock;

/// Shared headless wgpu GPU context for 2.5D perspective and 3D glTF export rendering.
/// Runs with zero windowing/WebView2 dependencies (works identically in GUI and `bench_project.exe`),
/// prefers DX12/Vulkan hardware on Vega 6, and falls back to software adapter (WARP) in headless CI.
pub struct Gpu3DContext {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_name: String,
}

static GPU_3D_CTX: OnceLock<Result<Gpu3DContext, String>> = OnceLock::new();

impl Gpu3DContext {
    pub fn global() -> VektorResult<&'static Gpu3DContext> {
        let res = GPU_3D_CTX.get_or_init(|| Self::init_blocking());
        res.as_ref()
            .map_err(|e| VektorError::ExportFailed(format!("wgpu 3D context unavailable: {e}")))
    }

    fn init_blocking() -> Result<Gpu3DContext, String> {
        let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
            backends: wgpu::Backends::DX12 | wgpu::Backends::VULKAN | wgpu::Backends::GL,
            ..Default::default()
        });

        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
        }))
        .ok()
        .or_else(|| {
            pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::LowPower,
                force_fallback_adapter: true,
                compatible_surface: None,
            }))
            .ok()
        })
        .ok_or_else(|| "No compatible DX12, Vulkan, or fallback GPU adapter found".to_string())?;

        let info = adapter.get_info();
        let limits = wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits());
        let (device, queue) = pollster::block_on(adapter.request_device(
            &wgpu::DeviceDescriptor {
                label: Some("vektor_render3d_device"),
                required_features: wgpu::Features::empty(),
                required_limits: limits,
                memory_hints: wgpu::MemoryHints::MemoryUsage,
                trace: wgpu::Trace::Off,
            },
        ))
        .map_err(|e| format!("Failed to create wgpu device on {}: {e}", info.name))?;

        Ok(Gpu3DContext {
            device,
            queue,
            adapter_name: format!("{} ({:?})", info.name, info.backend),
        })
    }

    pub fn create_staging_buffer(&self, width: u32, height: u32) -> (wgpu::Buffer, u32) {
        let unaligned = width * 4;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_row = ((unaligned + align - 1) / align) * align;
        let size = (padded_row as u64) * (height as u64);
        let buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("vektor_3d_readback"),
            size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        (buf, padded_row)
    }

    pub fn readback_rgba(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        color_tex: &wgpu::Texture,
        staging: &wgpu::Buffer,
        padded_row: u32,
        width: u32,
        height: u32,
        _out_rgba: &mut Vec<u8>,
    ) -> VektorResult<()> {
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: color_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        Ok(())
    }
}

pub fn finish_readback(
    ctx: &Gpu3DContext,
    staging: &wgpu::Buffer,
    padded_row: u32,
    width: u32,
    height: u32,
    out_rgba: &mut Vec<u8>,
) -> VektorResult<()> {
    let slice = staging.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    let _ = ctx.device.poll(wgpu::PollType::Wait);
    rx.recv()
        .map_err(|e| VektorError::ExportFailed(format!("GPU readback channel failed: {e}")))?
        .map_err(|e| VektorError::ExportFailed(format!("GPU readback map failed: {e}")))?;

    let mapped = slice.get_mapped_range();
    let unaligned = (width as usize) * 4;
    let stride = padded_row as usize;
    out_rgba.resize(unaligned * (height as usize), 0);
    for y in 0..(height as usize) {
        let src_off = y * stride;
        let dst_off = y * unaligned;
        out_rgba[dst_off..dst_off + unaligned].copy_from_slice(&mapped[src_off..src_off + unaligned]);
    }
    drop(mapped);
    staging.unmap();
    Ok(())
}
