import 'vite/client';
import type { BenriApi } from '../shared/types';

declare global {
  interface Window {
    benri: BenriApi;
  }
}
