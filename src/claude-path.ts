import { findClaudeBin } from './claude-client.js';

// Prints the claude CLI to use. The shell launcher calls this because the desktop app's copy moves on each update.
process.stdout.write(findClaudeBin() + '\n');
