import { evaluateKeyframedValue } from '../state/editorStore';
import type { TimelineClip, Track } from '../types/project';

interface RoutedNode {
  source: MediaElementAudioSourceNode;
  highpass: BiquadFilterNode;
  eqLow: BiquadFilterNode;
  eqMid: BiquadFilterNode;
  eqHigh: BiquadFilterNode;
  gain: GainNode;
  pan: StereoPannerNode;
}

export interface StereoMeterLevels {
  leftDb: number;  // -60..0
  rightDb: number; // -60..0
  clipping: boolean;
}

/**
 * Real-Time Web Audio Mixer with per-track volume/pan/mute/solo, clip fade envelopes,
 * and stereo AnalyserNode feeding the viewport dB peak meter.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private splitter: ChannelSplitterNode | null = null;
  private analyserL: AnalyserNode | null = null;
  private analyserR: AnalyserNode | null = null;
  private bufL = new Float32Array(256);
  private bufR = new Float32Array(256);
  private routed = new WeakMap<HTMLMediaElement, RoutedNode>();

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
      this.masterGain = this.ctx.createGain();
      this.splitter = this.ctx.createChannelSplitter(2);
      this.analyserL = this.ctx.createAnalyser();
      this.analyserR = this.ctx.createAnalyser();
      this.analyserL.fftSize = 256;
      this.analyserR.fftSize = 256;
      this.analyserL.smoothingTimeConstant = 0.65;
      this.analyserR.smoothingTimeConstant = 0.65;

      this.masterGain.connect(this.ctx.destination);
      this.masterGain.connect(this.splitter);
      this.splitter.connect(this.analyserL, 0);
      this.splitter.connect(this.analyserR, 1);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  attachAndMix(
    el: HTMLMediaElement,
    clip: TimelineClip,
    track: Track | undefined,
    anySolo: boolean,
    localTimeSec: number,
    isPlaying: boolean,
    duckFactor = 1.0
  ) {
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;

    let nodes = this.routed.get(el);
    if (!nodes) {
      try {
        const source = ctx.createMediaElementSource(el);
        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 10;

        const eqLow = ctx.createBiquadFilter();
        eqLow.type = 'lowshelf';
        eqLow.frequency.value = 110;
        eqLow.gain.value = 0;

        const eqMid = ctx.createBiquadFilter();
        eqMid.type = 'peaking';
        eqMid.frequency.value = 1200;
        eqMid.Q.value = 1.1;
        eqMid.gain.value = 0;

        const eqHigh = ctx.createBiquadFilter();
        eqHigh.type = 'highshelf';
        eqHigh.frequency.value = 7500;
        eqHigh.gain.value = 0;

        const gain = ctx.createGain();
        const pan = ctx.createStereoPanner();
        source.connect(highpass);
        highpass.connect(eqLow);
        eqLow.connect(eqMid);
        eqMid.connect(eqHigh);
        eqHigh.connect(gain);
        gain.connect(pan);
        pan.connect(this.masterGain);
        nodes = { source, highpass, eqLow, eqMid, eqHigh, gain, pan };
        this.routed.set(el, nodes);
      } catch {
        el.volume = Math.max(0, Math.min(1, clip.volume * (track?.volume ?? 1)));
        return;
      }
    }

    const fx = clip.audioFx;
    nodes.highpass.frequency.setTargetAtTime(
      fx && fx.highpassHz > 10 ? Math.min(400, fx.highpassHz) : 10,
      ctx.currentTime,
      0.02
    );
    nodes.eqLow.gain.setTargetAtTime(fx?.eqLowDb ?? 0, ctx.currentTime, 0.02);
    nodes.eqMid.gain.setTargetAtTime(fx?.eqMidDb ?? 0, ctx.currentTime, 0.02);
    nodes.eqHigh.gain.setTargetAtTime(fx?.eqHighDb ?? 0, ctx.currentTime, 0.02);

    const muted =
      !isPlaying ||
      clip.muted ||
      (track?.muted ?? false) ||
      (anySolo && !(track?.solo ?? false));

    let envelope = 1.0;
    if (clip.fadeInSec > 0.01 && localTimeSec < clip.fadeInSec) {
      envelope *= Math.max(0, localTimeSec / clip.fadeInSec);
    }
    const rem = clip.durationSec - localTimeSec;
    if (clip.fadeOutSec > 0.01 && rem < clip.fadeOutSec) {
      envelope *= Math.max(0, rem / clip.fadeOutSec);
    }

    const keyframedVol = evaluateKeyframedValue(clip, 'volume', localTimeSec);
    const keyframedPan = evaluateKeyframedValue(clip, 'pan', localTimeSec);
    const targetGain = muted
      ? 0
      : Math.max(0, Math.min(2.5, keyframedVol * (track?.volume ?? 1) * envelope * duckFactor));
    const attackTc = Math.max(0.005, (track?.duckAttackSec ?? 0.08) * 0.25);
    const releaseTc = Math.max(0.015, (track?.duckReleaseSec ?? 0.35) * 0.2);
    nodes.gain.gain.setTargetAtTime(targetGain, ctx.currentTime, duckFactor < 0.99 ? attackTc : releaseTc);
    nodes.pan.pan.setTargetAtTime(
      Math.max(-1, Math.min(1, (track?.pan ?? 0) + keyframedPan)),
      ctx.currentTime,
      0.02
    );
  }

  sampleLevels(isPlaying: boolean): StereoMeterLevels {
    if (!isPlaying || !this.analyserL || !this.analyserR) {
      return { leftDb: -60, rightDb: -60, clipping: false };
    }
    this.analyserL.getFloatTimeDomainData(this.bufL);
    this.analyserR.getFloatTimeDomainData(this.bufR);

    let peakL = 0;
    let peakR = 0;
    for (let i = 0; i < this.bufL.length; i++) {
      const al = Math.abs(this.bufL[i]);
      const ar = Math.abs(this.bufR[i]);
      if (al > peakL) peakL = al;
      if (ar > peakR) peakR = ar;
    }

    const toDb = (p: number) => (p <= 0.001 ? -60 : Math.max(-60, Math.min(0, 20 * Math.log10(p))));
    return {
      leftDb: toDb(peakL),
      rightDb: toDb(peakR),
      clipping: peakL >= 0.98 || peakR >= 0.98,
    };
  }

  dispose() {
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
