use crate::error::{VektorError, VektorResult};
use crate::export::render3d::camera::{build_25d_layer_mvp, Layer25DParams};
use crate::export::render3d::context::{finish_readback, Gpu3DContext};
use crate::export::types::ExportMask;
use bytemuck::{Pod, Zeroable};
use std::sync::OnceLock;

const PLANE_25D_WGSL: &str = r#"
struct Uniforms {
    mvp: mat4x4<f32>,
    crop: vec4<f32>,      // left, right, top, bottom
    blur_vel: vec2<f32>,
    opacity: f32,
    flags: u32,           // bit 0: has_mask, bit 1: mask_invert, bit 2: has_matte
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var s_linear: sampler;
@group(0) @binding(2) var t_src: texture_2d<f32>;
@group(0) @binding(3) var t_mask: texture_2d<f32>;
@group(0) @binding(4) var t_matte: texture_2d<f32>;

struct VsIn {
    @location(0) pos: vec2<f32>,
    @location(1) uv: vec2<f32>,
};

struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(in: VsIn) -> VsOut {
    var out: VsOut;
    out.clip_pos = u.mvp * vec4<f32>(in.pos, 0.0, 1.0);
    out.uv = in.uv;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let uv = in.uv;
    if (uv.x < u.crop.x || uv.x > (1.0 - u.crop.y) || uv.y < u.crop.z || uv.y > (1.0 - u.crop.w)) {
        discard;
    }

    var texel: vec4<f32>;
    if (dot(u.blur_vel, u.blur_vel) > 1e-7) {
        texel =
            textureSample(t_src, s_linear, clamp(uv - u.blur_vel * 1.0, vec2<f32>(0.0), vec2<f32>(1.0))) * 0.12 +
            textureSample(t_src, s_linear, clamp(uv - u.blur_vel * 0.5, vec2<f32>(0.0), vec2<f32>(1.0))) * 0.22 +
            textureSample(t_src, s_linear, uv) * 0.32 +
            textureSample(t_src, s_linear, clamp(uv + u.blur_vel * 0.5, vec2<f32>(0.0), vec2<f32>(1.0))) * 0.22 +
            textureSample(t_src, s_linear, clamp(uv + u.blur_vel * 1.0, vec2<f32>(0.0), vec2<f32>(1.0))) * 0.12;
    } else {
        texel = textureSample(t_src, s_linear, uv);
    }

    var alpha = texel.a * u.opacity;

    if ((u.flags & 1u) != 0u) {
        var ma = textureSample(t_mask, s_linear, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0))).a;
        if ((u.flags & 2u) != 0u) {
            ma = 1.0 - ma;
        }
        alpha = alpha * clamp(ma, 0.0, 1.0);
    }

    if ((u.flags & 4u) != 0u) {
        let mt = textureSample(t_matte, s_linear, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0))).r;
        alpha = alpha * clamp(mt, 0.0, 1.0);
    }

    return vec4<f32>(clamp(texel.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), clamp(alpha, 0.0, 1.0));
}
"#;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct PlaneUniforms {
    mvp: [[f32; 4]; 4],
    crop: [f32; 4],
    blur_vel: [f32; 2],
    opacity: f32,
    flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct QuadVertex {
    pos: [f32; 2],
    uv: [f32; 2],
}

const QUAD_VERTS: [QuadVertex; 4] = [
    QuadVertex { pos: [-1.0, -1.0], uv: [0.0, 1.0] },
    QuadVertex { pos: [1.0, -1.0], uv: [1.0, 1.0] },
    QuadVertex { pos: [-1.0, 1.0], uv: [0.0, 0.0] },
    QuadVertex { pos: [1.0, 1.0], uv: [1.0, 0.0] },
];

struct Plane25DPipelines {
    bgl: wgpu::BindGroupLayout,
    pipeline_nocull: wgpu::RenderPipeline,
    pipeline_cull: wgpu::RenderPipeline,
    vbo: wgpu::Buffer,
    sampler: wgpu::Sampler,
    white_tex: wgpu::Texture,
}

static PLANE_PIPELINES: OnceLock<Plane25DPipelines> = OnceLock::new();

fn get_pipelines(ctx: &Gpu3DContext) -> &'static Plane25DPipelines {
    PLANE_PIPELINES.get_or_init(|| {
        let device = &ctx.device;
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("vektor_plane25d_wgsl"),
            source: wgpu::ShaderSource::Wgsl(PLANE_25D_WGSL.into()),
        });

        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("vektor_plane25d_bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });

        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("vektor_plane25d_layout"),
            bind_group_layouts: &[&bgl],
            push_constant_ranges: &[],
        });

        let v_attrs = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 8,
                shader_location: 1,
            },
        ];

        let make_pipeline = |cull_mode: Option<wgpu::Face>| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("vektor_plane25d_pipe"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs_main"),
                    compilation_options: Default::default(),
                    buffers: &[wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<QuadVertex>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &v_attrs,
                    }],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs_main"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                primitive: wgpu::PrimitiveState {
                    topology: wgpu::PrimitiveTopology::TriangleStrip,
                    strip_index_format: None,
                    front_face: wgpu::FrontFace::Ccw,
                    cull_mode,
                    polygon_mode: wgpu::PolygonMode::Fill,
                    unclipped_depth: false,
                    conservative: false,
                },
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview: None,
                cache: None,
            })
        };

        let vbo = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("vektor_quad_vbo"),
            size: std::mem::size_of_val(&QUAD_VERTS) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        ctx.queue.write_buffer(&vbo, 0, bytemuck::cast_slice(&QUAD_VERTS));

        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("vektor_linear_sampler"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });

        let white_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("vektor_1x1_white"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        ctx.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &white_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[255u8, 255, 255, 255],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );

        Plane25DPipelines {
            bgl,
            pipeline_nocull: make_pipeline(None),
            pipeline_cull: make_pipeline(Some(wgpu::Face::Back)),
            vbo,
            sampler,
            white_tex,
        }
    })
}

/// Rasterizes a polygon/Bezier mask into an RGBA8 alpha buffer (width x height) with box-blur feathering.
pub fn rasterize_polygon_mask_rgba(
    mask: &ExportMask,
    local_t: f64,
    w: u32,
    h: u32,
) -> Option<Vec<u8>> {
    if mask.shape != "polygon" || mask.points.len() < 3 {
        return None;
    }

    // Interpolate optional motion-tracked mask offset
    let (mut dx, mut dy) = (0.0_f64, 0.0_f64);
    if !mask.track_offsets.is_empty() {
        let offs = &mask.track_offsets;
        if local_t <= offs[0].time_offset_sec {
            dx = offs[0].dx;
            dy = offs[0].dy;
        } else if local_t >= offs[offs.len() - 1].time_offset_sec {
            dx = offs[offs.len() - 1].dx;
            dy = offs[offs.len() - 1].dy;
        } else {
            for win in offs.windows(2) {
                if local_t >= win[0].time_offset_sec && local_t <= win[1].time_offset_sec {
                    let span = (win[1].time_offset_sec - win[0].time_offset_sec).max(1e-5);
                    let t = (local_t - win[0].time_offset_sec) / span;
                    dx = win[0].dx + (win[1].dx - win[0].dx) * t;
                    dy = win[0].dy + (win[1].dy - win[0].dy) * t;
                    break;
                }
            }
        }
    }

    // Flatten cubic Bezier segments into a dense polygon in pixel space
    let mut poly: Vec<(f32, f32)> = Vec::with_capacity(mask.points.len() * 8);
    let n = mask.points.len();
    for i in 0..n {
        let p0 = &mask.points[i];
        let p1 = &mask.points[(i + 1) % n];
        let x0 = ((p0.x + dx) * w as f64) as f32;
        let y0 = ((p0.y + dy) * h as f64) as f32;
        let x3 = ((p1.x + dx) * w as f64) as f32;
        let y3 = ((p1.y + dy) * h as f64) as f32;
        if let (Some(cx2), Some(cy2), Some(cx1), Some(cy1)) = (p0.cx2, p0.cy2, p1.cx1, p1.cy1) {
            let x1 = ((cx2 + dx) * w as f64) as f32;
            let y1 = ((cy2 + dy) * h as f64) as f32;
            let x2 = ((cx1 + dx) * w as f64) as f32;
            let y2 = ((cy1 + dy) * h as f64) as f32;
            for step in 0..8 {
                let t = step as f32 / 8.0;
                let mt = 1.0 - t;
                let px = mt * mt * mt * x0
                    + 3.0 * mt * mt * t * x1
                    + 3.0 * mt * t * t * x2
                    + t * t * t * x3;
                let py = mt * mt * mt * y0
                    + 3.0 * mt * mt * t * y1
                    + 3.0 * mt * t * t * y2
                    + t * t * t * y3;
                poly.push((px, py));
            }
        } else {
            poly.push((x0, y0));
        }
    }

    let uw = w as usize;
    let uh = h as usize;
    let mut alpha_map = vec![0.0_f32; uw * uh];
    let mut xs: Vec<f32> = Vec::with_capacity(32);

    // Scanline even-odd polygon fill
    for y in 0..uh {
        let yf = y as f32 + 0.5;
        xs.clear();
        for i in 0..poly.len() {
            let (x0, y0) = poly[i];
            let (x1, y1) = poly[(i + 1) % poly.len()];
            if (y0 <= yf && y1 > yf) || (y1 <= yf && y0 > yf) {
                let t = (yf - y0) / (y1 - y0);
                xs.push(x0 + t * (x1 - x0));
            }
        }
        xs.sort_by(|a, b| a.total_cmp(b));
        for pair in xs.chunks_exact(2) {
            let a = (pair[0].floor() as i32).clamp(0, uw as i32) as usize;
            let b = (pair[1].ceil() as i32).clamp(0, uw as i32) as usize;
            for x in a..b {
                alpha_map[y * uw + x] = 1.0;
            }
        }
    }

    // Separable 2-pass box blur for soft feathering
    let rad = ((mask.feather * (w.min(h) as f64) * 0.45).round() as usize).min(24);
    if rad > 0 {
        let mut tmp = vec![0.0_f32; uw * uh];
        let denom = (2 * rad + 1) as f32;
        for y in 0..uh {
            for x in 0..uw {
                let mut sum = 0.0;
                for k in -(rad as i32)..=(rad as i32) {
                    let sx = (x as i32 + k).clamp(0, uw as i32 - 1) as usize;
                    sum += alpha_map[y * uw + sx];
                }
                tmp[y * uw + x] = sum / denom;
            }
        }
        for y in 0..uh {
            for x in 0..uw {
                let mut sum = 0.0;
                for k in -(rad as i32)..=(rad as i32) {
                    let sy = (y as i32 + k).clamp(0, uh as i32 - 1) as usize;
                    sum += tmp[sy * uw + x];
                }
                alpha_map[y * uw + x] = sum / denom;
            }
        }
    }

    let mut rgba = vec![255u8; uw * uh * 4];
    for i in 0..(uw * uh) {
        rgba[i * 4 + 3] = (alpha_map[i].clamp(0.0, 1.0) * 255.0).round() as u8;
    }
    Some(rgba)
}

/// Reusable GPU target session for streaming multi-frame 2.5D rendering with zero per-frame VRAM alloc.
pub struct Plane25DSession {
    out_w: u32,
    out_h: u32,
    src_w: u32,
    src_h: u32,
    color_tex: wgpu::Texture,
    color_view: wgpu::TextureView,
    src_tex: wgpu::Texture,
    src_view: wgpu::TextureView,
    mask_tex: Option<(wgpu::Texture, wgpu::TextureView, u32, u32)>,
    matte_tex: Option<(wgpu::Texture, wgpu::TextureView, u32, u32)>,
    uniform_buf: wgpu::Buffer,
    staging_buf: wgpu::Buffer,
    padded_row: u32,
}

impl Plane25DSession {
    pub fn new(
        ctx: &Gpu3DContext,
        src_w: u32,
        src_h: u32,
        out_w: u32,
        out_h: u32,
        mask_dims: Option<(u32, u32)>,
        matte_dims: Option<(u32, u32)>,
    ) -> Self {
        let device = &ctx.device;
        let color_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("vektor_25d_color"),
            size: wgpu::Extent3d {
                width: out_w,
                height: out_h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let color_view = color_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let src_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("vektor_25d_src"),
            size: wgpu::Extent3d {
                width: src_w,
                height: src_h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let src_view = src_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let mk_tex = |label: &str, dims: (u32, u32)| {
            let t = device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width: dims.0,
                    height: dims.1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let v = t.create_view(&wgpu::TextureViewDescriptor::default());
            (t, v, dims.0, dims.1)
        };

        let mask_tex = mask_dims.map(|d| mk_tex("vektor_25d_mask", d));
        let matte_tex = matte_dims.map(|d| mk_tex("vektor_25d_matte", d));

        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("vektor_25d_uniform"),
            size: std::mem::size_of::<PlaneUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let (staging_buf, padded_row) = ctx.create_staging_buffer(out_w, out_h);

        Self {
            out_w,
            out_h,
            src_w,
            src_h,
            color_tex,
            color_view,
            src_tex,
            src_view,
            mask_tex,
            matte_tex,
            uniform_buf,
            staging_buf,
            padded_row,
        }
    }

    pub fn upload_src_rgba(&self, ctx: &Gpu3DContext, rgba: &[u8]) {
        ctx.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.src_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(self.src_w * 4),
                rows_per_image: Some(self.src_h),
            },
            wgpu::Extent3d {
                width: self.src_w,
                height: self.src_h,
                depth_or_array_layers: 1,
            },
        );
    }

    pub fn upload_mask_rgba(&self, ctx: &Gpu3DContext, rgba: &[u8]) {
        if let Some((ref t, _, mw, mh)) = self.mask_tex {
            ctx.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: t,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(mw * 4),
                    rows_per_image: Some(mh),
                },
                wgpu::Extent3d {
                    width: mw,
                    height: mh,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    pub fn upload_matte_rgba(&self, ctx: &Gpu3DContext, rgba: &[u8]) {
        if let Some((ref t, _, mw, mh)) = self.matte_tex {
            ctx.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: t,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(mw * 4),
                    rows_per_image: Some(mh),
                },
                wgpu::Extent3d {
                    width: mw,
                    height: mh,
                    depth_or_array_layers: 1,
                },
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_frame(
        &self,
        ctx: &Gpu3DContext,
        params: Layer25DParams,
        crop: [f32; 4],
        blur_vel: [f32; 2],
        opacity: f32,
        backface_cull: bool,
        has_mask: bool,
        mask_invert: bool,
        has_matte: bool,
        out_rgba: &mut Vec<u8>,
    ) -> VektorResult<()> {
        let pipes = get_pipelines(ctx);
        let mvp = build_25d_layer_mvp(params);
        let mut flags = 0u32;
        if has_mask {
            flags |= 1;
        }
        if mask_invert {
            flags |= 2;
        }
        if has_matte {
            flags |= 4;
        }

        let uni = PlaneUniforms {
            mvp: mvp.to_cols_array_2d(),
            crop,
            blur_vel,
            opacity: opacity.clamp(0.0, 1.0),
            flags,
        };
        ctx.queue.write_buffer(&self.uniform_buf, 0, bytemuck::bytes_of(&uni));

        let white_view = pipes.white_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let mask_view = self
            .mask_tex
            .as_ref()
            .map(|(_, v, _, _)| v)
            .unwrap_or(&white_view);
        let matte_view = self
            .matte_tex
            .as_ref()
            .map(|(_, v, _, _)| v)
            .unwrap_or(&white_view);

        let bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("vektor_25d_bg"),
            layout: &pipes.bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.uniform_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&pipes.sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&self.src_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(mask_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::TextureView(matte_view),
                },
            ],
        });

        let mut encoder = ctx
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("vektor_25d_enc"),
            });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("vektor_25d_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.color_view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
            });
            pass.set_pipeline(if backface_cull {
                &pipes.pipeline_cull
            } else {
                &pipes.pipeline_nocull
            });
            pass.set_bind_group(0, &bg, &[]);
            pass.set_vertex_buffer(0, pipes.vbo.slice(..));
            pass.draw(0..4, 0..1);
        }

        ctx.readback_rgba(
            &mut encoder,
            &self.color_tex,
            &self.staging_buf,
            self.padded_row,
            self.out_w,
            self.out_h,
            out_rgba,
        )?;
        ctx.queue.submit(Some(encoder.finish()));
        finish_readback(ctx, &self.staging_buf, self.padded_row, self.out_w, self.out_h, out_rgba)
            .map_err(|e| VektorError::ExportFailed(format!("2.5D GPU readback: {e}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headless_wgpu_renders_tilted_25d_quad_with_alpha_edges() {
        let Ok(ctx) = Gpu3DContext::global() else {
            // Skip cleanly only if running on an environment with zero software/hardware GPU drivers
            return;
        };
        let session = Plane25DSession::new(ctx, 64, 64, 64, 64, None, None);
        let mut src = vec![0u8; 64 * 64 * 4];
        for px in src.chunks_exact_mut(4) {
            px[0] = 240;
            px[1] = 180;
            px[2] = 40;
            px[3] = 255;
        }
        session.upload_src_rgba(ctx, &src);

        let mut out = Vec::new();
        session
            .render_frame(
                ctx,
                Layer25DParams {
                    tx: 0.0,
                    ty: 0.0,
                    tz: -0.2,
                    scale: 0.8,
                    rot_x_deg: 18.0,
                    rot_y_deg: 35.0,
                    rot_z_deg: 0.0,
                    fov_deg: 45.0,
                    canvas_aspect: 1.0,
                    media_aspect: 1.0,
                },
                [0.0; 4],
                [0.01, 0.0],
                1.0,
                false,
                false,
                false,
                false,
                &mut out,
            )
            .expect("2.5D wgpu render failed");

        assert_eq!(out.len(), 64 * 64 * 4);
        // Center pixel should be opaque golden-orange, corner pixel should be transparent alpha=0
        let center = (32 * 64 + 32) * 4;
        assert!(out[center + 3] > 240, "center alpha should be opaque");
        assert!(out[center] > 200, "center R should be bright");
        assert_eq!(out[3], 0, "top-left corner should be transparent");
    }
}
