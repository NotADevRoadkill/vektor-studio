import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyMagneticV1,
  evaluateKeyframedValue,
  useEditorStore,
} from './editorStore';
import {
  defaultColorGrade,
  defaultTransform,
  type MediaAsset,
  type TimelineClip,
} from '../types/project';

function makeAsset(id: string, durationSec = 10): MediaAsset {
  return {
    id,
    contentHash: `hash_${id}`,
    path: `C:/clips/${id}.mp4`,
    name: `${id}.mp4`,
    mediaType: 'video',
    durationSec,
    width: 3840,
    height: 2160,
    fps: 30,
    videoCodec: 'h264',
    pixFmt: 'yuv420p',
    bitDepth: 8,
    bitrateBps: 30_000_000,
    fileSizeBytes: 35_000_000,
    audioCodec: 'aac',
    audioChannels: 2,
    sampleRate: 48000,
    hasVideo: true,
    hasAudio: true,
    needsProxy: true,
    isAv1: false,
    is4k: true,
    proxyStatus: 'ready',
    proxyProgress: 1,
    proxyPath: `C:/cache/${id}_720p.mp4`,
    peaksFile: null,
    spriteFile: null,
    spriteMeta: null,
  };
}

describe('editorStore timeline & magnetic engine', () => {
  beforeEach(() => {
    useEditorStore.getState().newProject();
    useEditorStore.setState({ media: [makeAsset('m1', 10), makeAsset('m2', 6)] });
  });

  it('closes gaps magnetically on V1 and preserves linked overlays', () => {
    const base: TimelineClip[] = [
      {
        id: 'c1',
        trackId: 'v1',
        mediaId: 'm1',
        kind: 'video',
        name: 'c1',
        startSec: 2,
        durationSec: 4,
        sourceInSec: 0,
        sourceDurationSec: 10,
        speed: 1,
        volume: 1,
        muted: false,
        fadeInSec: 0,
        fadeOutSec: 0,
        linkedToClipId: null,
        transform: defaultTransform(),
        color: defaultColorGrade(),
        keyframes: {},
        transitionIn: null,
        transitionOut: null,
        text: null,
      },
      {
        id: 'c2',
        trackId: 'v1',
        mediaId: 'm2',
        kind: 'video',
        name: 'c2',
        startSec: 9,
        durationSec: 5,
        sourceInSec: 0,
        sourceDurationSec: 6,
        speed: 1,
        volume: 1,
        muted: false,
        fadeInSec: 0,
        fadeOutSec: 0,
        linkedToClipId: null,
        transform: defaultTransform(),
        color: defaultColorGrade(),
        keyframes: {},
        transitionIn: null,
        transitionOut: null,
        text: null,
      },
      {
        id: 'overlay1',
        trackId: 'v2',
        mediaId: 'm2',
        kind: 'video',
        name: 'overlay1',
        startSec: 10,
        durationSec: 2,
        sourceInSec: 0,
        sourceDurationSec: 6,
        speed: 1,
        volume: 1,
        muted: false,
        fadeInSec: 0,
        fadeOutSec: 0,
        linkedToClipId: 'c2',
        transform: defaultTransform(),
        color: defaultColorGrade(),
        keyframes: {},
        transitionIn: null,
        transitionOut: null,
        text: null,
      },
    ];

    const compacted = applyMagneticV1(base);
    expect(compacted.find((c) => c.id === 'c1')?.startSec).toBe(0);
    expect(compacted.find((c) => c.id === 'c2')?.startSec).toBe(4);
    // Linked overlay shifted by -5s along with c2
    expect(compacted.find((c) => c.id === 'overlay1')?.startSec).toBe(5);
  });

  it('splits clips at playhead, supports magnetic ripple delete, and undoes cleanly', () => {
    const st = useEditorStore.getState();
    st.appendMediaToTimeline('m1');
    st.appendMediaToTimeline('m2');
    expect(useEditorStore.getState().clips.length).toBe(2);

    // Split m1 at t = 4s
    const firstId = useEditorStore.getState().clips[0].id;
    useEditorStore.getState().selectClip(firstId);
    useEditorStore.getState().setCurrentTime(4);
    useEditorStore.getState().splitAtPlayhead();

    const afterSplit = useEditorStore.getState().clips;
    expect(afterSplit.length).toBe(3);
    expect(afterSplit[0].durationSec).toBeCloseTo(4);
    expect(afterSplit[1].startSec).toBeCloseTo(4);
    expect(afterSplit[1].sourceInSec).toBeCloseTo(4);
    expect(afterSplit[1].durationSec).toBeCloseTo(6);

    // Delete the right half (selected after split) with Magnet ON -> m2 ripples from 10s to 4s
    useEditorStore.getState().deleteSelectedClip();
    const afterDel = useEditorStore.getState().clips;
    expect(afterDel.length).toBe(2);
    expect(afterDel[1].startSec).toBeCloseTo(4);

    // Undo restores all 3 clips
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().clips.length).toBe(3);

    // Redo reapplies deletion
    useEditorStore.getState().redo();
    expect(useEditorStore.getState().clips.length).toBe(2);
  });

  it('interpolates linear and easeInOut keyframes accurately', () => {
    useEditorStore.getState().appendMediaToTimeline('m1');
    const clip = useEditorStore.getState().clips[0];
    clip.keyframes.scale = [
      { id: 'k1', timeOffsetSec: 0, value: 1, easing: 'linear' },
      { id: 'k2', timeOffsetSec: 2, value: 2, easing: 'linear' },
      { id: 'k3', timeOffsetSec: 4, value: 0, easing: 'easeInOut' },
    ];

    expect(evaluateKeyframedValue(clip, 'scale', 0)).toBeCloseTo(1);
    expect(evaluateKeyframedValue(clip, 'scale', 1)).toBeCloseTo(1.5);
    expect(evaluateKeyframedValue(clip, 'scale', 3)).toBeCloseTo(1.0);
    expect(evaluateKeyframedValue(clip, 'scale', 4)).toBeCloseTo(0);
  });

  it('deduplicates no-op batch edits and undoes/redoes slider & clipboard ops in one step', () => {
    const st = useEditorStore.getState();
    st.appendMediaToTimeline('m1');
    const clipId = useEditorStore.getState().clips[0].id;
    const pastBefore = useEditorStore.getState().past.length;

    // Clicking a clip without moving should NOT push a duplicate snapshot
    useEditorStore.getState().beginBatchEdit();
    useEditorStore.getState().endBatchEdit();
    expect(useEditorStore.getState().past.length).toBe(pastBefore);

    // Dragging a slider/wheel from 0 -> 0.5 -> 0.9 pushes exactly 1 undo step
    useEditorStore.getState().beginBatchEdit();
    useEditorStore.getState().updateClipColor(clipId, { exposure: 0.5 });
    useEditorStore.getState().updateClipColor(clipId, { exposure: 0.9 });
    useEditorStore.getState().endBatchEdit();
    expect(useEditorStore.getState().past.length).toBe(pastBefore + 1);
    expect(useEditorStore.getState().clips[0].color.exposure).toBeCloseTo(0.9);

    // Single Ctrl+Z reverts immediately back to 0
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().clips[0].color.exposure).toBeCloseTo(0);

    // Single Ctrl+Y restores 0.9
    useEditorStore.getState().redo();
    expect(useEditorStore.getState().clips[0].color.exposure).toBeCloseTo(0.9);

    // Copy + Paste and Duplicate work cleanly with undo
    useEditorStore.getState().selectClip(clipId);
    useEditorStore.getState().copySelectedClip();
    useEditorStore.getState().setCurrentTime(12);
    useEditorStore.getState().pasteClipAtPlayhead();
    expect(useEditorStore.getState().clips.length).toBe(2);

    useEditorStore.getState().duplicateSelectedClip();
    expect(useEditorStore.getState().clips.length).toBe(3);

    useEditorStore.getState().undo();
    expect(useEditorStore.getState().clips.length).toBe(2);
  });

  it('supports Tier 2 multi-select, group move, detach audio (J/L-cut), slip trim, and adjustment layers', () => {
    const st = useEditorStore.getState();
    st.appendMediaToTimeline('m1'); // 0..10s on v1
    st.appendMediaToTimeline('m2'); // 10..16s on v1
    const [c1, c2] = useEditorStore.getState().clips;

    // Multi-select + group drag
    useEditorStore.getState().selectClip(c1.id, false);
    useEditorStore.getState().selectClip(c2.id, true);
    expect(useEditorStore.getState().selectedClipIds).toEqual([c1.id, c2.id]);
    useEditorStore.getState().moveClipsByDelta([c1.id, c2.id], 2.5);
    expect(useEditorStore.getState().clips[0].startSec).toBeCloseTo(2.5);
    expect(useEditorStore.getState().clips[1].startSec).toBeCloseTo(12.5);

    // Detach audio (J/L-cut): mutes source video clip & creates synced audio clip on A1
    useEditorStore.getState().detachAudioFromClip(c1.id);
    const afterDetach = useEditorStore.getState().clips;
    expect(afterDetach.length).toBe(3);
    const vClip = afterDetach.find((c) => c.id === c1.id)!;
    const aClip = afterDetach.find((c) => c.kind === 'audio')!;
    expect(vClip.muted).toBe(true);
    expect(aClip.trackId).toBe('a1');
    expect(aClip.startSec).toBeCloseTo(vClip.startSec);
    expect(aClip.durationSec).toBeCloseTo(vClip.durationSec);

    // Slip trim clamps inside [0, sourceDurationSec - durationSec * speed]
    useEditorStore.getState().trimClip(c1.id, 'right', -4, true); // dur becomes 6s out of 10s source
    useEditorStore.getState().slipClip(c1.id, 3.0);
    expect(useEditorStore.getState().clips.find((c) => c.id === c1.id)!.sourceInSec).toBeCloseTo(3.0);
    useEditorStore.getState().slipClip(c1.id, 99.0);
    expect(useEditorStore.getState().clips.find((c) => c.id === c1.id)!.sourceInSec).toBeCloseTo(4.0);
    useEditorStore.getState().slipClip(c1.id, -99.0);
    expect(useEditorStore.getState().clips.find((c) => c.id === c1.id)!.sourceInSec).toBeCloseTo(0.0);

    // Adjustment layer spawns on V2 and switches inspector to color
    useEditorStore.getState().setCurrentTime(1.5);
    useEditorStore.getState().addAdjustmentLayer();
    const adj = useEditorStore.getState().clips.find((c) => c.kind === 'adjustment')!;
    expect(adj).toBeDefined();
    expect(adj.trackId).toBe('v2');
    expect(adj.startSec).toBeCloseTo(1.5);
    expect(useEditorStore.getState().activeInspectorTab).toBe('color');

    // Multi-select delete removes all selected clips in one step
    useEditorStore.getState().selectClips([aClip.id, adj.id]);
    useEditorStore.getState().deleteSelectedClip(false);
    expect(useEditorStore.getState().clips.length).toBe(2);
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().clips.length).toBe(4);

    // 9:16 Shorts sequence, blurred background fill, and viral caption presets serialize cleanly
    useEditorStore.getState().setSequenceFormat(1080, 1920, 60);
    useEditorStore.getState().setBackgroundFill('blur');
    useEditorStore.getState().setCaptionPreset('hyper-meme');
    const proj = useEditorStore.getState().serializeProject();
    expect(proj.width).toBe(1080);
    expect(proj.height).toBe(1920);
    expect(proj.backgroundFill).toBe('blur');
    expect(proj.captionStyle?.preset).toBe('hyper-meme');
    expect(proj.captionStyle?.uppercase).toBe(true);
  });

  it('bakes and clears motion track keyframes undoably and binary-searches dense tracks accurately', () => {
    const st = useEditorStore.getState();
    st.appendMediaToTimeline('m1');
    const clipId = useEditorStore.getState().clips[0].id;

    const kfsX = Array.from({ length: 41 }, (_, i) => ({
      id: `mtx_${i}`,
      timeOffsetSec: i * 0.1,
      value: -0.5 + i * 0.025,
      easing: 'linear' as const,
    }));
    const kfsY = Array.from({ length: 41 }, (_, i) => ({
      id: `mty_${i}`,
      timeOffsetSec: i * 0.1,
      value: 0.4 - i * 0.02,
      easing: 'linear' as const,
    }));

    useEditorStore.getState().applyMotionTrackKeyframes(clipId, kfsX, kfsY);
    const tracked = useEditorStore.getState().clips[0];
    expect(tracked.keyframes.x?.length).toBe(41);
    expect(tracked.keyframes.y?.length).toBe(41);
    // Exact O(log N) midpoint & edge checks
    expect(evaluateKeyframedValue(tracked, 'x', -0.5)).toBeCloseTo(-0.5, 5);
    expect(evaluateKeyframedValue(tracked, 'x', 2.05)).toBeCloseTo(-0.5 + 20.5 * 0.025, 5);
    expect(evaluateKeyframedValue(tracked, 'y', 2.05)).toBeCloseTo(0.4 - 20.5 * 0.02, 5);
    expect(evaluateKeyframedValue(tracked, 'x', 9.9)).toBeCloseTo(0.5, 5);

    // Single Ctrl+Z reverts the entire baked track cleanly
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().clips[0].keyframes.x).toBeUndefined();
    expect(useEditorStore.getState().clips[0].keyframes.y).toBeUndefined();

    // Redo restores, then Clear Track removes X/Y undoably
    useEditorStore.getState().redo();
    expect(useEditorStore.getState().clips[0].keyframes.x?.length).toBe(41);
    useEditorStore.getState().clearMotionTrackKeyframes(clipId);
    expect(useEditorStore.getState().clips[0].keyframes.x).toBeUndefined();
    useEditorStore.getState().undo();
    expect(useEditorStore.getState().clips[0].keyframes.x?.length).toBe(41);
  });

  it('tracks manual vs autosave revisions without losing edits made during async saves', () => {
    const st = useEditorStore.getState();
    expect(st.revision).toBe(0);
    expect(st.lastSavedRevision).toBe(0);

    // Edit 1: rename project -> marks dirty
    st.setProjectName('Director Cut');
    const rev1 = useEditorStore.getState().revision;
    expect(rev1).toBeGreaterThan(0);
    expect(useEditorStore.getState().lastSavedRevision).toBe(0);

    // Background autosave of rev1 must NOT clear manual unsaved state!
    useEditorStore.getState().markAutosaved(rev1);
    expect(useEditorStore.getState().lastAutosavedRevision).toBe(rev1);
    expect(useEditorStore.getState().lastSavedRevision).toBe(0);

    // Simulate concurrent edit (rev2) happening while manual save of rev1 is in flight
    useEditorStore.getState().appendMediaToTimeline('m1');
    const rev2 = useEditorStore.getState().revision;
    expect(rev2).toBeGreaterThan(rev1);

    // Manual save finishes for rev1 -> project must REMAIN dirty because rev2 > rev1!
    useEditorStore.getState().markSaved(rev1);
    expect(useEditorStore.getState().lastSavedRevision).toBe(rev1);
    expect(useEditorStore.getState().revision).toBe(rev2);
    expect(useEditorStore.getState().revision !== useEditorStore.getState().lastSavedRevision).toBe(true);

    // Manual save finishes for rev2 -> now clean
    useEditorStore.getState().markSaved(rev2);
    expect(useEditorStore.getState().revision === useEditorStore.getState().lastSavedRevision).toBe(true);
  });

  it('supports v0.6.0 2.5D/3D keyframes, Bezier easing, model3d clips, rippleDeleteRange, compounds & live sync', () => {
    // 1. Import & place a .glb model3d asset onto V2
    const glbAsset: MediaAsset = {
      ...makeAsset('glb1', 5),
      mediaType: 'model3d',
      name: 'Mascot.glb',
      path: 'C:/models/Mascot.glb',
      hasAudio: false,
      needsProxy: false,
      modelAnimations: ['Idle', 'Wave'],
      modelMeshCount: 4,
    };
    useEditorStore.getState().addMediaAssets([glbAsset]);
    useEditorStore.getState().appendMediaToTimeline('glb1');
    const modelClip = useEditorStore.getState().clips.find((c) => c.kind === 'model3d')!;
    expect(modelClip).toBeDefined();
    expect(modelClip.trackId).toBe('v2');
    expect(modelClip.model3d?.animationName).toBe('Idle');

    // 2. Keyframe z, rotX, rotY, and volume with cubic Bezier easing
    useEditorStore.getState().setKeyframeValueAt(modelClip.id, 'rotY', 0, 0, 'linear');
    useEditorStore.getState().setKeyframeValueAt(modelClip.id, 'rotY', 2, 90, 'bezier');
    useEditorStore.getState().updateKeyframe(
      modelClip.id,
      'rotY',
      useEditorStore.getState().clips.find((c) => c.id === modelClip.id)!.keyframes.rotY![1].id,
      { bezier: [0.16, 1, 0.3, 1] }
    );
    const updatedModel = useEditorStore.getState().clips.find((c) => c.id === modelClip.id)!;
    // Whip ease-out curve at midpoint t=1s should exceed linear 45 deg
    expect(evaluateKeyframedValue(updatedModel, 'rotY', 1)).toBeGreaterThan(68);

    // 3. Transcript rippleDeleteRange splits & closes gaps across clips and captions
    useEditorStore.getState().newProject();
    useEditorStore.setState({ media: [makeAsset('m1', 10)] });
    useEditorStore.getState().appendMediaToTimeline('m1'); // 0..10s
    useEditorStore.getState().setCaptions([
      {
        id: 'cap1',
        startSec: 1,
        endSec: 6,
        text: 'hello um world',
        words: [
          { word: 'hello', startSec: 1, endSec: 2 },
          { word: 'um', startSec: 2.5, endSec: 4.5 },
          { word: 'world', startSec: 5, endSec: 6 },
        ],
      },
    ]);
    useEditorStore.getState().rippleDeleteRange(2.5, 4.5);
    const afterRipple = useEditorStore.getState().clips;
    expect(afterRipple.length).toBe(2);
    expect(afterRipple[0].durationSec).toBeCloseTo(2.5);
    expect(afterRipple[1].startSec).toBeCloseTo(2.5);
    expect(afterRipple[1].sourceInSec).toBeCloseTo(4.5);
    expect(useEditorStore.getState().captions[0].text).toBe('hello world');
    expect(useEditorStore.getState().captions[0].words?.[1].startSec).toBeCloseTo(3.0);

    // 4. Compound clip pack + unpack round-trip
    const ids = useEditorStore.getState().clips.map((c) => c.id);
    useEditorStore.getState().selectClips(ids);
    useEditorStore.getState().groupSelectedIntoCompound();
    expect(useEditorStore.getState().clips.length).toBe(1);
    const comp = useEditorStore.getState().clips[0];
    expect(comp.kind).toBe('compound');
    expect(comp.compoundClips?.length).toBe(2);
    useEditorStore.getState().unpackCompoundClip(comp.id);
    expect(useEditorStore.getState().clips.length).toBe(2);

    // 5. Live MCP Timeline Patch applies undoably
    useEditorStore.getState().applyLiveTimelinePatch({
      width: 1080,
      height: 1920,
      label: 'MCP 9:16 Live Patch',
    });
    expect(useEditorStore.getState().projectWidth).toBe(1080);
    expect(useEditorStore.getState().projectHeight).toBe(1920);
  });
});
