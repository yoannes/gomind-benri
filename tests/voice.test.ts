import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VoiceService } from '../electron/services/voice';
import {
  buildSherpaArgs,
  encodePcm16Wav,
  parseSherpaTranscript,
  VOICE_MODEL_ASSET,
  VOICE_MODEL_REQUIRED_FILES,
  voiceRuntimeAsset,
} from '../electron/services/voice-protocol';
import { float32ToPcm16 } from '../src/renderer/voice-audio';
import { VOICE_MAX_PCM16_BYTES, VOICE_SAMPLE_RATE } from '../src/shared/voice';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('voice protocol helpers', () => {
  it('resolves pinned HTTPS sherpa-onnx assets with SHA-256 digests for macOS and Linux', () => {
    for (const [platform, arch] of [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'x64'],
      ['linux', 'arm64'],
    ] as const) {
      const asset = voiceRuntimeAsset(platform, arch);
      expect(asset).not.toBeNull();
      expect(asset?.url.startsWith('https://github.com/k2-fsa/sherpa-onnx/releases/')).toBe(true);
      expect(asset?.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(voiceRuntimeAsset('win32', 'x64')).toBeNull();
    expect(VOICE_MODEL_ASSET.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('encodes valid 16kHz mono PCM16 WAV headers and rejects invalid buffers', () => {
    const pcm = float32ToPcm16(new Float32Array([-1, 0, 0.5, 1, 2, -2]));
    expect(pcm.byteLength).toBe(12);
    const wav = encodePcm16Wav(pcm, VOICE_SAMPLE_RATE);
    expect(wav.byteLength).toBe(56);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(12);
    expect(wav.readInt16LE(44)).toBe(-32768);
    expect(wav.readInt16LE(46)).toBe(0);
    expect(wav.readInt16LE(50)).toBe(32767);
    expect(wav.readInt16LE(52)).toBe(32767);
    expect(wav.readInt16LE(54)).toBe(-32768);

    expect(() => encodePcm16Wav(new Uint8Array(0))).toThrow();
    expect(() => encodePcm16Wav(new Uint8Array(3))).toThrow();
    expect(() => encodePcm16Wav(new Uint8Array(4), 48000)).toThrow();
    expect(() => encodePcm16Wav(new Uint8Array(VOICE_MAX_PCM16_BYTES + 2))).toThrow();
  });

  it('builds exact Parakeet TDT v3 sherpa-onnx-offline CLI arguments', () => {
    const args = buildSherpaArgs('/models/parakeet', '/tmp/clip.wav', 99);
    expect(args).toEqual([
      '--encoder=/models/parakeet/encoder.int8.onnx',
      '--decoder=/models/parakeet/decoder.int8.onnx',
      '--joiner=/models/parakeet/joiner.int8.onnx',
      '--tokens=/models/parakeet/tokens.txt',
      '--model-type=nemo_transducer',
      '--decoding-method=greedy_search',
      '--num-threads=8',
      '/tmp/clip.wav',
    ]);
  });

  it('parses the JSON transcript emitted by sherpa-onnx-offline', () => {
    expect(
      parseSherpaTranscript(
        '{"lang":"","emotion":"","event":"","text":" Hello from Parakeet. ","timestamps":[0.1]}\n'
      )
    ).toBe('Hello from Parakeet.');
    expect(parseSherpaTranscript('{"text":""}\n')).toBe('');
    expect(parseSherpaTranscript('not json at all\n')).toBeNull();
  });
});

describe('VoiceService lifecycle', () => {
  it('reports installed state only when runtime binary and all model files are regular files', async () => {
    const userData = makeTempDir('benri-voice-svc-');
    const runtime = voiceRuntimeAsset('darwin', 'arm64');
    if (!runtime) throw new Error('Expected darwin arm64 asset');
    const service = new VoiceService(userData, () => {}, runtime);

    expect(service.getStatus().supported).toBe(true);
    expect(service.getStatus().installed).toBe(false);
    const missingResult = await service.transcribe(new Uint8Array([0, 0]), VOICE_SAMPLE_RATE);
    expect(missingResult.ok).toBe(false);

    const runtimeBin = path.join(
      userData,
      'voice',
      'runtime',
      runtime.dirName,
      runtime.binaryRelPath
    );
    fs.mkdirSync(path.dirname(runtimeBin), { recursive: true });
    fs.writeFileSync(runtimeBin, '#!/bin/sh\n', { mode: 0o755 });

    const modelDir = path.join(userData, 'voice', 'models', VOICE_MODEL_ASSET.dirName);
    fs.mkdirSync(modelDir, { recursive: true });
    for (const file of VOICE_MODEL_REQUIRED_FILES) {
      fs.writeFileSync(path.join(modelDir, file), 'stub');
    }

    const ready = service.getStatus();
    expect(ready.installed).toBe(true);
    expect(ready.model.installedBytes).toBeGreaterThan(0);

    const removed = service.remove();
    expect(removed.ok).toBe(true);
    expect(removed.status.installed).toBe(false);
  });
});
