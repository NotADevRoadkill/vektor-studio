use crate::error::{VektorError, VektorResult};
use crate::export::render3d::camera::{CAMERA_FAR, CAMERA_NEAR};
use crate::export::render3d::context::{finish_readback, Gpu3DContext};
use crate::export::types::ExportModel3DConfig;
use bytemuck::{Pod, Zeroable};
use glam::{Mat4, Quat, Vec3};
use std::path::Path;
use std::sync::OnceLock;

const MAX_EXPORT_TEX_DIM: u32 = 2048;

const GLTF_PBR_WGSL: &str = r#"
struct SceneUniforms {
    mvp: mat4x4<f32>,
    model: mat4x4<f32>,
    base_color: vec4<f32>,
    key_dir: vec4<f32>,      // xyz = light dir (toward light), w = key intensity
    key_color: vec4<f32>,    // rgb = key color, w = ambient intensity
    fill_color: vec4<f32>,   // rgb = fill/rim color, w = exposure
    cam_pos: vec4<f32>,      // xyz = camera world pos, w = roughness
    pbr_params: vec4<f32>,   // x = metallic, y = has_tex, z = unlit, w = opacity
};

@group(0) @binding(0) var<uniform> u: SceneUniforms;
@group(0) @binding(1) var s_tex: sampler;
@group(0) @binding(2) var t_base: texture_2d<f32>;

struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
};

struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) world_pos: vec3<f32>,
    @location(1) world_n: vec3<f32>,
    @location(2) uv: vec2<f32>,
};

@vertex
fn vs_main(in: VsIn) -> VsOut {
    var out: VsOut;
    let wp = u.model * vec4<f32>(in.pos, 1.0);
    out.clip_pos = u.mvp * vec4<f32>(in.pos, 1.0);
    out.world_pos = wp.xyz;
    let wn = (u.model * vec4<f32>(in.normal, 0.0)).xyz;
    out.world_n = normalize(wn + vec3<f32>(1e-5, 1e-5, 1e-5));
    out.uv = in.uv;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    var albedo = u.base_color;
    if (u.pbr_params.y > 0.5) {
        let texel = textureSample(t_base, s_tex, in.uv);
        albedo = albedo * texel;
    }
    let alpha = clamp(albedo.a * u.pbr_params.w, 0.0, 1.0);
    if (alpha < 0.01) {
        discard;
    }

    if (u.pbr_params.z > 0.5) {
        return vec4<f32>(clamp(albedo.rgb * u.fill_color.w, vec3<f32>(0.0), vec3<f32>(1.0)), alpha);
    }

    let N = normalize(in.world_n);
    let V = normalize(u.cam_pos.xyz - in.world_pos);
    let L = normalize(u.key_dir.xyz);
    let H = normalize(L + V);

    let ndl = max(dot(N, L), 0.0);
    let ndh = max(dot(N, H), 0.0);
    let ndv = max(dot(N, V), 0.0);

    let rough = clamp(u.cam_pos.w, 0.08, 1.0);
    let metal = clamp(u.pbr_params.x, 0.0, 1.0);
    let shininess = mix(96.0, 4.0, rough * rough);
    let spec_pow = pow(ndh, shininess) * mix(0.25, 1.15, 1.0 - rough);
    let spec_col = mix(vec3<f32>(0.06), albedo.rgb, metal);

    // Hemisphere + 3-point key/fill/rim lighting
    let hemi = mix(vec3<f32>(0.22, 0.24, 0.30), vec3<f32>(1.0, 0.99, 0.97), N.y * 0.5 + 0.5);
    let fill_dir = normalize(vec3<f32>(-L.x, 0.35, 0.65));
    let fill_ndl = max(dot(N, fill_dir), 0.0);
    let rim = pow(1.0 - ndv, 3.0) * 0.38;

    let diffuse = albedo.rgb * (1.0 - metal * 0.85);
    var lit = diffuse * hemi * u.key_color.w
            + diffuse * u.key_color.rgb * (ndl * u.key_dir.w)
            + diffuse * u.fill_color.rgb * (fill_ndl * 0.45)
            + spec_col * u.key_color.rgb * (spec_pow * u.key_dir.w)
            + u.fill_color.rgb * rim;

    lit = lit * u.fill_color.w;
    // Filmic ACES-like soft rolloff so highlights stay crisp on SDR BT.709
    lit = (lit * (2.51 * lit + 0.03)) / (lit * (2.43 * lit + 0.59) + 0.14);
    lit = pow(clamp(lit, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(1.0 / 2.2));
    return vec4<f32>(lit, alpha);
}
"#;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct MeshVertex {
    pos: [f32; 3],
    normal: [f32; 3],
    uv: [f32; 2],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct SceneUniforms {
    mvp: [[f32; 4]; 4],
    model: [[f32; 4]; 4],
    base_color: [f32; 4],
    key_dir: [f32; 4],
    key_color: [f32; 4],
    fill_color: [f32; 4],
    cam_pos: [f32; 4],
    pbr_params: [f32; 4],
}

struct GpuPrimitive {
    vbo: wgpu::Buffer,
    ibo: wgpu::Buffer,
    index_count: u32,
    base_color: [f32; 4],
    metallic: f32,
    roughness: f32,
    has_tex: bool,
    tex_index: Option<usize>,
}

struct NodeData {
    local_t: Vec3,
    local_r: Quat,
    local_s: Vec3,
    children: Vec<usize>,
    mesh_idx: Option<usize>,
}

enum AnimValues {
    Translation(Vec<Vec3>),
    Rotation(Vec<Quat>),
    Scale(Vec<Vec3>),
}

struct AnimChannel {
    node_idx: usize,
    inputs: Vec<f32>,
    outputs: AnimValues,
}

struct AnimClip {
    name: String,
    duration: f32,
    channels: Vec<AnimChannel>,
}

pub struct LoadedGltfScene {
    nodes: Vec<NodeData>,
    roots: Vec<usize>,
    meshes: Vec<Vec<GpuPrimitive>>,
    textures: Vec<(wgpu::Texture, wgpu::TextureView)>,
    animations: Vec<AnimClip>,
    norm_center: Vec3,
    norm_scale: f32,
}

struct GltfPipeline {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
    sampler: wgpu::Sampler,
    _white_tex: wgpu::Texture,
    white_view: wgpu::TextureView,
}

static GLTF_PIPE: OnceLock<GltfPipeline> = OnceLock::new();

fn get_gltf_pipeline(ctx: &Gpu3DContext) -> &'static GltfPipeline {
    GLTF_PIPE.get_or_init(|| {
        let device = &ctx.device;
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("vektor_gltf_pbr_wgsl"),
            source: wgpu::ShaderSource::Wgsl(GLTF_PBR_WGSL.into()),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("vektor_gltf_bgl"),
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
            ],
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("vektor_gltf_layout"),
            bind_group_layouts: &[&bgl],
            push_constant_ranges: &[],
        });
        let attrs = [
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x3,
                offset: 0,
                shader_location: 0,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x3,
                offset: 12,
                shader_location: 1,
            },
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32x2,
                offset: 24,
                shader_location: 2,
            },
        ];
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("vektor_gltf_pipe"),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<MeshVertex>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &attrs,
                }],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                front_face: wgpu::FrontFace::Ccw,
                cull_mode: None,
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format: wgpu::TextureFormat::Depth32Float,
                depth_write_enabled: true,
                depth_compare: wgpu::CompareFunction::Less,
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            multiview: None,
            cache: None,
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("vektor_gltf_sampler"),
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let white_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("vektor_gltf_white"),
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
        let white_view = white_tex.create_view(&wgpu::TextureViewDescriptor::default());
        GltfPipeline {
            bgl,
            pipeline,
            sampler,
            _white_tex: white_tex,
            white_view,
        }
    })
}

fn image_data_to_rgba(img: &gltf::image::Data) -> (Vec<u8>, u32, u32) {
    let w = img.width;
    let h = img.height;
    let rgba: Vec<u8> = match img.format {
        gltf::image::Format::R8G8B8A8 => img.pixels.clone(),
        gltf::image::Format::R8G8B8 => {
            let mut out = Vec::with_capacity((w * h * 4) as usize);
            for c in img.pixels.chunks_exact(3) {
                out.extend_from_slice(&[c[0], c[1], c[2], 255]);
            }
            out
        }
        gltf::image::Format::R8 => {
            let mut out = Vec::with_capacity((w * h * 4) as usize);
            for &g in &img.pixels {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        gltf::image::Format::R8G8 => {
            let mut out = Vec::with_capacity((w * h * 4) as usize);
            for c in img.pixels.chunks_exact(2) {
                out.extend_from_slice(&[c[0], c[0], c[0], c[1]]);
            }
            out
        }
        _ => vec![255u8; (w * h * 4) as usize],
    };

    if w > MAX_EXPORT_TEX_DIM || h > MAX_EXPORT_TEX_DIM {
        if let Some(buf) = image::RgbaImage::from_raw(w, h, rgba.clone()) {
            let scale = (MAX_EXPORT_TEX_DIM as f32 / w.max(h) as f32).min(1.0);
            let nw = ((w as f32 * scale).round() as u32).max(1);
            let nh = ((h as f32 * scale).round() as u32).max(1);
            let resized =
                image::imageops::resize(&buf, nw, nh, image::imageops::FilterType::Triangle);
            return (resized.into_raw(), nw, nh);
        }
    }
    (rgba, w, h)
}

impl LoadedGltfScene {
    pub fn load_from_path(ctx: &Gpu3DContext, path: &Path) -> VektorResult<Self> {
        let (doc, buffers, images) = gltf::import(path)
            .map_err(|e| VektorError::ExportFailed(format!("glTF import failed ({}): {e}", path.display())))?;
        Self::from_gltf_parts(ctx, doc, buffers, images)
    }

    pub fn load_from_slice(ctx: &Gpu3DContext, bytes: &[u8]) -> VektorResult<Self> {
        let (doc, buffers, images) = gltf::import_slice(bytes)
            .map_err(|e| VektorError::ExportFailed(format!("glTF slice import failed: {e}")))?;
        Self::from_gltf_parts(ctx, doc, buffers, images)
    }

    fn from_gltf_parts(
        ctx: &Gpu3DContext,
        doc: gltf::Document,
        buffers: Vec<gltf::buffer::Data>,
        images: Vec<gltf::image::Data>,
    ) -> VektorResult<Self> {
        let mut textures = Vec::with_capacity(images.len());
        for img in &images {
            let (rgba, w, h) = image_data_to_rgba(img);
            let tex = ctx.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("vektor_gltf_tex"),
                size: wgpu::Extent3d {
                    width: w.max(1),
                    height: h.max(1),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8UnormSrgb,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            ctx.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(w.max(1) * 4),
                    rows_per_image: Some(h.max(1)),
                },
                wgpu::Extent3d {
                    width: w.max(1),
                    height: h.max(1),
                    depth_or_array_layers: 1,
                },
            );
            let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
            textures.push((tex, view));
        }

        let mut bb_min = Vec3::splat(f32::INFINITY);
        let mut bb_max = Vec3::splat(f32::NEG_INFINITY);

        let mut meshes = Vec::new();
        for mesh in doc.meshes() {
            let mut prims = Vec::new();
            for prim in mesh.primitives() {
                let reader = prim.reader(|b| Some(&buffers[b.index()]));
                let Some(pos_iter) = reader.read_positions() else {
                    continue;
                };
                let positions: Vec<[f32; 3]> = pos_iter.collect();
                if positions.is_empty() {
                    continue;
                }
                let normals: Vec<[f32; 3]> = reader
                    .read_normals()
                    .map(|it| it.collect())
                    .unwrap_or_else(|| vec![[0.0, 1.0, 0.0]; positions.len()]);
                let uvs: Vec<[f32; 2]> = reader
                    .read_tex_coords(0)
                    .map(|tc| tc.into_f32().collect())
                    .unwrap_or_else(|| vec![[0.0, 0.0]; positions.len()]);
                let indices: Vec<u32> = reader
                    .read_indices()
                    .map(|it| it.into_u32().collect())
                    .unwrap_or_else(|| (0..positions.len() as u32).collect());
                if indices.is_empty() {
                    continue;
                }

                let mut verts = Vec::with_capacity(positions.len());
                for i in 0..positions.len() {
                    let p = Vec3::from(positions[i]);
                    bb_min = bb_min.min(p);
                    bb_max = bb_max.max(p);
                    verts.push(MeshVertex {
                        pos: positions[i],
                        normal: normals.get(i).copied().unwrap_or([0.0, 1.0, 0.0]),
                        uv: uvs.get(i).copied().unwrap_or([0.0, 0.0]),
                    });
                }

                let vbo = ctx.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("vektor_gltf_vbo"),
                    size: (verts.len() * std::mem::size_of::<MeshVertex>()) as u64,
                    usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                ctx.queue.write_buffer(&vbo, 0, bytemuck::cast_slice(&verts));

                let ibo = ctx.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("vektor_gltf_ibo"),
                    size: (indices.len() * std::mem::size_of::<u32>()) as u64,
                    usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                ctx.queue.write_buffer(&ibo, 0, bytemuck::cast_slice(&indices));

                let mat = prim.material();
                let pbr = mat.pbr_metallic_roughness();
                let base_color = pbr.base_color_factor();
                let tex_index = pbr
                    .base_color_texture()
                    .map(|info| info.texture().source().index());

                prims.push(GpuPrimitive {
                    vbo,
                    ibo,
                    index_count: indices.len() as u32,
                    base_color,
                    metallic: pbr.metallic_factor(),
                    roughness: pbr.roughness_factor(),
                    has_tex: tex_index.map(|idx| idx < textures.len()).unwrap_or(false),
                    tex_index,
                });
            }
            meshes.push(prims);
        }

        let mut nodes = Vec::new();
        for node in doc.nodes() {
            let (t, r, s) = node.transform().decomposed();
            nodes.push(NodeData {
                local_t: Vec3::from(t),
                local_r: Quat::from_array(r),
                local_s: Vec3::from(s),
                children: node.children().map(|c| c.index()).collect(),
                mesh_idx: node.mesh().map(|m| m.index()),
            });
        }

        let roots: Vec<usize> = doc
            .default_scene()
            .or_else(|| doc.scenes().next())
            .map(|sc| sc.nodes().map(|n| n.index()).collect())
            .unwrap_or_else(|| (0..nodes.len()).collect());

        let mut animations = Vec::new();
        for (ai, anim) in doc.animations().enumerate() {
            let mut channels = Vec::new();
            let mut max_dur = 0.0_f32;
            for ch in anim.channels() {
                let reader = ch.reader(|b| Some(&buffers[b.index()]));
                let Some(inputs_it) = reader.read_inputs() else {
                    continue;
                };
                let inputs: Vec<f32> = inputs_it.collect();
                if let Some(&last) = inputs.last() {
                    max_dur = max_dur.max(last);
                }
                let Some(outputs_raw) = reader.read_outputs() else {
                    continue;
                };
                let outputs = match outputs_raw {
                    gltf::animation::util::ReadOutputs::Translations(it) => {
                        AnimValues::Translation(it.map(Vec3::from).collect())
                    }
                    gltf::animation::util::ReadOutputs::Rotations(it) => {
                        AnimValues::Rotation(it.into_f32().map(Quat::from_array).collect())
                    }
                    gltf::animation::util::ReadOutputs::Scales(it) => {
                        AnimValues::Scale(it.map(Vec3::from).collect())
                    }
                    gltf::animation::util::ReadOutputs::MorphTargetWeights(_) => continue,
                };
                channels.push(AnimChannel {
                    node_idx: ch.target().node().index(),
                    inputs,
                    outputs,
                });
            }
            animations.push(AnimClip {
                name: anim
                    .name()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("Animation {ai}")),
                duration: max_dur.max(0.01),
                channels,
            });
        }

        // Normalize bounding box into studio unit cube [-0.75..0.75] matching ThreeSceneRenderer
        let (norm_center, norm_scale) = if bb_min.is_finite() && bb_max.is_finite() {
            let center = (bb_min + bb_max) * 0.5;
            let extent = (bb_max - bb_min).max_element().max(1e-4);
            (center, 1.5 / extent)
        } else {
            (Vec3::ZERO, 1.0)
        };

        Ok(Self {
            nodes,
            roots,
            meshes,
            textures,
            animations,
            norm_center,
            norm_scale,
        })
    }

    fn eval_node_matrices(&self, anim_name: Option<&str>, anim_t: f32, looping: bool) -> Vec<Mat4> {
        let mut ts: Vec<Vec3> = self.nodes.iter().map(|n| n.local_t).collect();
        let mut rs: Vec<Quat> = self.nodes.iter().map(|n| n.local_r).collect();
        let mut ss: Vec<Vec3> = self.nodes.iter().map(|n| n.local_s).collect();

        let clip_opt = anim_name
            .and_then(|name| self.animations.iter().find(|a| a.name == name))
            .or_else(|| self.animations.first());

        if let Some(clip) = clip_opt {
            let t = if looping && clip.duration > 0.01 {
                anim_t.rem_euclid(clip.duration)
            } else {
                anim_t.clamp(0.0, clip.duration)
            };
            for ch in &clip.channels {
                if ch.node_idx >= self.nodes.len() || ch.inputs.is_empty() {
                    continue;
                }
                let (i0, i1, alpha) = find_key_interval(&ch.inputs, t);
                match &ch.outputs {
                    AnimValues::Translation(v) if i1 < v.len() => {
                        ts[ch.node_idx] = v[i0].lerp(v[i1], alpha);
                    }
                    AnimValues::Rotation(v) if i1 < v.len() => {
                        rs[ch.node_idx] = v[i0].normalize().slerp(v[i1].normalize(), alpha);
                    }
                    AnimValues::Scale(v) if i1 < v.len() => {
                        ss[ch.node_idx] = v[i0].lerp(v[i1], alpha);
                    }
                    _ => {}
                }
            }
        }

        let mut world = vec![Mat4::IDENTITY; self.nodes.len()];
        for &r in &self.roots {
            self.walk_world(r, Mat4::IDENTITY, &ts, &rs, &ss, &mut world);
        }
        world
    }

    fn walk_world(
        &self,
        idx: usize,
        parent: Mat4,
        ts: &[Vec3],
        rs: &[Quat],
        ss: &[Vec3],
        world: &mut [Mat4],
    ) {
        if idx >= self.nodes.len() {
            return;
        }
        let local = Mat4::from_scale_rotation_translation(ss[idx], rs[idx], ts[idx]);
        let cur = parent * local;
        world[idx] = cur;
        for &child in &self.nodes[idx].children {
            self.walk_world(child, cur, ts, rs, ss, world);
        }
    }
}

fn find_key_interval(inputs: &[f32], t: f32) -> (usize, usize, f32) {
    if inputs.len() <= 1 || t <= inputs[0] {
        return (0, 0, 0.0);
    }
    let last = inputs.len() - 1;
    if t >= inputs[last] {
        return (last, last, 0.0);
    }
    for i in 0..last {
        if t >= inputs[i] && t <= inputs[i + 1] {
            let span = (inputs[i + 1] - inputs[i]).max(1e-5);
            return (i, i + 1, (t - inputs[i]) / span);
        }
    }
    (last, last, 0.0)
}

pub struct GltfRenderSession {
    out_w: u32,
    out_h: u32,
    color_tex: wgpu::Texture,
    color_view: wgpu::TextureView,
    depth_view: wgpu::TextureView,
    staging_buf: wgpu::Buffer,
    padded_row: u32,
}

impl GltfRenderSession {
    pub fn new(ctx: &Gpu3DContext, out_w: u32, out_h: u32) -> Self {
        let color_tex = ctx.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("vektor_gltf_color"),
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
        let depth_tex = ctx.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("vektor_gltf_depth"),
            size: wgpu::Extent3d {
                width: out_w,
                height: out_h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Depth32Float,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let depth_view = depth_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let (staging_buf, padded_row) = ctx.create_staging_buffer(out_w, out_h);

        Self {
            out_w,
            out_h,
            color_tex,
            color_view,
            depth_view,
            staging_buf,
            padded_row,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_frame(
        &self,
        ctx: &Gpu3DContext,
        scene: &LoadedGltfScene,
        cfg: &ExportModel3DConfig,
        tx: f32,
        ty: f32,
        tz: f32,
        scale: f32,
        rot_x_deg: f32,
        rot_y_deg: f32,
        rot_z_deg: f32,
        fov_deg: f32,
        opacity: f32,
        local_t: f32,
        out_rgba: &mut Vec<u8>,
    ) -> VektorResult<()> {
        let pipe = get_gltf_pipeline(ctx);
        let aspect = (self.out_w as f32) / (self.out_h.max(1) as f32);
        let fov = fov_deg.clamp(15.0, 120.0);
        let fov_rad = fov.to_radians();
        let cam_dist = 1.0 / (fov_rad * 0.5).tan();
        let cam_pos = Vec3::new(0.0, 0.0, cam_dist);

        let proj = Mat4::perspective_rh(fov_rad, aspect, CAMERA_NEAR, CAMERA_FAR);
        let view = Mat4::from_translation(-cam_pos);

        let spin_y = rot_y_deg + (cfg.auto_spin_y_deg_per_sec as f32) * local_t;
        let root_rot = Quat::from_euler(
            glam::EulerRot::YXZ,
            spin_y.to_radians(),
            rot_x_deg.to_radians(),
            rot_z_deg.to_radians(),
        );
        let root_translate = Vec3::new(tx * aspect, -ty, tz * cam_dist * 0.5);
        let root_model = Mat4::from_scale_rotation_translation(
            Vec3::splat(scale.max(0.05) * scene.norm_scale),
            root_rot,
            root_translate,
        ) * Mat4::from_translation(-scene.norm_center);

        let anim_t = local_t * (cfg.animation_speed as f32).max(0.0);
        let node_mats = scene.eval_node_matrices(cfg.animation_name.as_deref(), anim_t, cfg.animation_loop);

        // Lighting preset matching ThreeSceneRenderer
        let az = (cfg.key_light_azimuth_deg as f32).to_radians();
        let el = (cfg.key_light_elevation_deg as f32).to_radians();
        let key_dir = Vec3::new(el.cos() * az.sin(), el.sin(), el.cos() * az.cos()).normalize();
        let (key_rgb, fill_rgb, unlit_flag) = match cfg.light_preset.as_str() {
            "dramatic" => ([1.0, 0.88, 0.72], [0.22, 0.35, 0.75], 0.0_f32),
            "neon" => ([0.95, 0.25, 0.90], [0.15, 0.88, 1.0], 0.0_f32),
            "flat" => ([1.0, 1.0, 1.0], [1.0, 1.0, 1.0], 1.0_f32),
            _ => ([1.0, 0.97, 0.93], [0.55, 0.72, 1.0], 0.0_f32), // studio
        };

        let mut draw_items: Vec<(wgpu::Buffer, wgpu::BindGroup, usize, usize)> = Vec::new();
        for (ni, node) in scene.nodes.iter().enumerate() {
            let Some(mi) = node.mesh_idx else { continue };
            let Some(prims) = scene.meshes.get(mi) else { continue };
            let model = root_model * node_mats[ni];
            let mvp = proj * view * model;
            for (pi, prim) in prims.iter().enumerate() {
                let uni = SceneUniforms {
                    mvp: mvp.to_cols_array_2d(),
                    model: model.to_cols_array_2d(),
                    base_color: prim.base_color,
                    key_dir: [key_dir.x, key_dir.y, key_dir.z, cfg.key_light_intensity as f32],
                    key_color: [key_rgb[0], key_rgb[1], key_rgb[2], cfg.ambient_intensity as f32],
                    fill_color: [fill_rgb[0], fill_rgb[1], fill_rgb[2], cfg.exposure as f32],
                    cam_pos: [cam_pos.x, cam_pos.y, cam_pos.z, prim.roughness],
                    pbr_params: [
                        prim.metallic,
                        if prim.has_tex { 1.0 } else { 0.0 },
                        unlit_flag,
                        opacity.clamp(0.0, 1.0),
                    ],
                };
                let ubuf = ctx.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("vektor_gltf_u"),
                    size: std::mem::size_of::<SceneUniforms>() as u64,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                ctx.queue.write_buffer(&ubuf, 0, bytemuck::bytes_of(&uni));

                let tex_view = prim
                    .tex_index
                    .and_then(|idx| scene.textures.get(idx))
                    .map(|(_, v)| v)
                    .unwrap_or(&pipe.white_view);
                let bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("vektor_gltf_bg"),
                    layout: &pipe.bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: ubuf.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::Sampler(&pipe.sampler),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::TextureView(tex_view),
                        },
                    ],
                });
                draw_items.push((ubuf, bg, mi, pi));
            }
        }

        let mut encoder = ctx
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("vektor_gltf_enc"),
            });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("vektor_gltf_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.color_view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &self.depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
            });
            pass.set_pipeline(&pipe.pipeline);
            for (_, bg, mi, pi) in &draw_items {
                let prim = &scene.meshes[*mi][*pi];
                pass.set_bind_group(0, bg, &[]);
                pass.set_vertex_buffer(0, prim.vbo.slice(..));
                pass.set_index_buffer(prim.ibo.slice(..), wgpu::IndexFormat::Uint32);
                pass.draw_indexed(0..prim.index_count, 0, 0..1);
            }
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
            .map_err(|e| VektorError::ExportFailed(format!("glTF GPU readback: {e}")))
    }
}

/// Probes a `.glb`/`.gltf` file without FFprobe to extract animation names, mesh count, and duration.
pub fn probe_gltf_metadata(path: &Path) -> VektorResult<(Vec<String>, u32, f64)> {
    let gltf = gltf::Gltf::open(path)
        .map_err(|e| VektorError::InvalidInput(format!("Invalid glTF/GLB file: {e}")))?;
    let mesh_count = gltf.meshes().count() as u32;
    let mut anim_names = Vec::new();
    for (i, a) in gltf.animations().enumerate() {
        anim_names.push(
            a.name()
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("Animation {i}")),
        );
    }
    let default_dur = 5.0_f64;
    Ok((anim_names, mesh_count, default_dur))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::render3d::camera::DEFAULT_FOV_DEG;

    /// Builds a minimal valid binary `.glb` containing a centered triangle in memory.
    fn build_minimal_triangle_glb() -> Vec<u8> {
        let positions: [f32; 9] = [-0.8, -0.6, 0.0, 0.8, -0.6, 0.0, 0.0, 0.8, 0.0];
        let bin: Vec<u8> = bytemuck::cast_slice(&positions).to_vec();
        let mut bin_padded = bin.clone();
        while bin_padded.len() % 4 != 0 {
            bin_padded.push(0);
        }
        let json = format!(
            r#"{{"asset":{{"version":"2.0"}},"scene":0,"scenes":[{{"nodes":[0]}}],"nodes":[{{"mesh":0}}],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0}}}}]}}],"buffers":[{{"byteLength":{}}}],"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":{}}}],"accessors":[{{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[-0.8,-0.6,0.0],"max":[0.8,0.8,0.0]}}]}}"#,
            bin.len(),
            bin.len()
        );
        let mut json_padded = json.into_bytes();
        while json_padded.len() % 4 != 0 {
            json_padded.push(b' ');
        }

        let total_len = 12 + 8 + json_padded.len() + 8 + bin_padded.len();
        let mut glb = Vec::with_capacity(total_len);
        glb.extend_from_slice(b"glTF");
        glb.extend_from_slice(&2u32.to_le_bytes());
        glb.extend_from_slice(&(total_len as u32).to_le_bytes());
        glb.extend_from_slice(&(json_padded.len() as u32).to_le_bytes());
        glb.extend_from_slice(&0x4E4F534Au32.to_le_bytes()); // JSON
        glb.extend_from_slice(&json_padded);
        glb.extend_from_slice(&(bin_padded.len() as u32).to_le_bytes());
        glb.extend_from_slice(&0x004E4942u32.to_le_bytes()); // BIN
        glb.extend_from_slice(&bin_padded);
        glb
    }

    #[test]
    fn headless_wgpu_renders_minimal_glb_mesh() {
        let Ok(ctx) = Gpu3DContext::global() else {
            return;
        };
        let glb = build_minimal_triangle_glb();
        let scene = LoadedGltfScene::load_from_slice(ctx, &glb).expect("load glb failed");
        let session = GltfRenderSession::new(ctx, 64, 64);
        let mut out = Vec::new();
        session
            .render_frame(
                ctx,
                &scene,
                &ExportModel3DConfig::default(),
                0.0,
                0.0,
                0.0,
                1.0,
                0.0,
                15.0,
                0.0,
                DEFAULT_FOV_DEG,
                1.0,
                0.0,
                &mut out,
            )
            .expect("glTF render failed");

        assert_eq!(out.len(), 64 * 64 * 4);
        let opaque_pixels = out.chunks_exact(4).filter(|px| px[3] > 200).count();
        assert!(
            opaque_pixels > 200,
            "expected rendered triangle pixels > 200, got {opaque_pixels}"
        );
        assert_eq!(out[3], 0, "corner pixel should remain transparent");
    }
}
