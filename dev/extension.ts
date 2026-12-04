import type { ExtensionAPI } from '@mariozechner/pi-coding-agent';
import { registerCommands } from '../index.ts';

export default function developmentExtension(pi: ExtensionAPI) {
  registerCommands(pi, true);
}
