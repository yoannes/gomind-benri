import path from 'node:path';
import { VOICE_MAX_PCM16_BYTES, VOICE_MODEL_ID, VOICE_SAMPLE_RATE } from '../../src/shared/voice';

export interface VoiceArchiveAsset {
  url: string;
  filename: string;
  dirName: string;
  sha256: string;
  sizeBytes: number;
}

export interface VoiceRuntimeAsset extends VoiceArchiveAsset {
  binaryRelPath: string;
  libDirRelPath: string;
}

const SHERPA_ONNX_VERSION = '2.0.4';

export const VOICE_MODEL_ASSET: VoiceArchiveAsset = {
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
  filename: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
  dirName: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
  sha256: '45894326b0394a80b928be7f80dad937e94275acd0ebbd8de356c95f4d539f9d',
  sizeBytes: 488_140_948,
};

export const VOICE_MODEL_REQUIRED_FILES = [
  'encoder.int8.onnx',
  'decoder.int8.onnx',
  'joiner.int8.onnx',
  'tokens.txt',
] as const;

export const VOICE_MODEL_METADATA = {
  id: VOICE_MODEL_ID,
  name: 'Parakeet TDT v3',
  description: 'Fast, offline. Auto-detects 25 European languages.',
  quality: 'Very good',
} as const;

const RELEASE_BASE = `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_ONNX_VERSION}`;

export function voiceRuntimeAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): VoiceRuntimeAsset | null {
  if (platform === 'darwin' && arch === 'arm64') {
    const dirName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-osx-arm64-shared-no-tts`;
    return {
      url: `${RELEASE_BASE}/${dirName}.tar.bz2`,
      filename: `${dirName}.tar.bz2`,
      dirName,
      sha256: '3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824',
      sizeBytes: 30_081_908,
      binaryRelPath: path.join('bin', 'sherpa-onnx-offline'),
      libDirRelPath: 'lib',
    };
  }
  if (platform === 'darwin' && arch === 'x64') {
    const dirName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-osx-x64-shared-no-tts`;
    return {
      url: `${RELEASE_BASE}/${dirName}.tar.bz2`,
      filename: `${dirName}.tar.bz2`,
      dirName,
      sha256: 'd91a4de138514c454adc7f5c684358e1a8d32b6478ea0ac53529b3ff0e72598c',
      sizeBytes: 33_829_674,
      binaryRelPath: path.join('bin', 'sherpa-onnx-offline'),
      libDirRelPath: 'lib',
    };
  }
  if (platform === 'linux' && arch === 'x64') {
    const dirName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-linux-x64-shared-no-tts`;
    return {
      url: `${RELEASE_BASE}/${dirName}.tar.bz2`,
      filename: `${dirName}.tar.bz2`,
      dirName,
      sha256: 'cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327',
      sizeBytes: 41_877_951,
      binaryRelPath: path.join('bin', 'sherpa-onnx-offline'),
      libDirRelPath: 'lib',
    };
  }
  if (platform === 'linux' && arch === 'arm64') {
    const dirName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-linux-aarch64-shared-cpu`;
    return {
      url: `${RELEASE_BASE}/${dirName}.tar.bz2`,
      filename: `${dirName}.tar.bz2`,
      dirName,
      sha256: 'e17a7c8a8871863f7d6ea5521d33b1ac9700dbf5ee131772834fbe17a1eced4e',
      sizeBytes: 43_867_763,
      binaryRelPath: path.join('bin', 'sherpa-onnx-offline'),
      libDirRelPath: 'lib',
    };
  }
  return null;
}

export function encodePcm16Wav(pcm16: Uint8Array, sampleRate = VOICE_SAMPLE_RATE): Buffer {
  if (sampleRate !== VOICE_SAMPLE_RATE) {
    throw new Error(`Unsupported sample rate: ${sampleRate}.`);
  }
  if (pcm16.byteLength === 0 || pcm16.byteLength % 2 !== 0) {
    throw new Error('Audio recording is empty or invalid.');
  }
  if (pcm16.byteLength > VOICE_MAX_PCM16_BYTES) {
    throw new Error('Recording exceeds the maximum supported length.');
  }
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm16.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm16.byteLength, 40);
  return Buffer.concat([header, Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)]);
}

export function buildSherpaArgs(modelDir: string, wavPath: string, numThreads: number): string[] {
  const threads = Math.max(1, Math.min(8, Math.round(numThreads)));
  return [
    `--encoder=${path.join(modelDir, 'encoder.int8.onnx')}`,
    `--decoder=${path.join(modelDir, 'decoder.int8.onnx')}`,
    `--joiner=${path.join(modelDir, 'joiner.int8.onnx')}`,
    `--tokens=${path.join(modelDir, 'tokens.txt')}`,
    '--model-type=nemo_transducer',
    '--decoding-method=greedy_search',
    `--num-threads=${threads}`,
    wavPath,
  ];
}

export function parseSherpaTranscript(stdout: string): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as { text?: unknown };
      if (typeof parsed.text === 'string') {
        return parsed.text.trim();
      }
    } catch {
      // Continue checking earlier lines.
    }
  }
  return null;
}

export function isValidDownloadUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
