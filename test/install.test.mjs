import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { mergeEnv, connectNumber } from '../scripts/install.mjs';

test('installer merges keys into .env without losing other lines', () => {
  const merged = mergeEnv('# note\nA=\nB=keep\n', { A: 'x$&y', C: 'has # and space', 'bad key': 'no', D: 'two\nlines' });
  assert.deepEqual({ ...parseEnv(merged) }, { A: 'x$&y', B: 'keep', C: 'has # and space' });
  assert.match(merged, /^# note\n/);
});

test('installer changes the voice webhook only after confirmation and saves the old one first', async () => {
  const config = { SIGNALWIRE_SPACE_URL: 'https://x.signalwire.com', SIGNALWIRE_PROJECT_ID: 'p', SIGNALWIRE_API_TOKEN: 't', SIGNALWIRE_PHONE_NUMBER: '+12025550101', PUBLIC_WEBHOOK_URL: 'https://bridge.example.com/' };
  const wanted = 'https://bridge.example.com/voice/inbound';
  const run = async (current, yes) => {
    const log = [];
    const request = async (url, options) => {
      log.push(options.method);
      const number = { sid: 'PN1', phone_number: '+12025550101', voice_url: current, voice_method: 'POST' };
      return { ok: true, json: async () => options.method === 'GET' ? { incoming_phone_numbers: [number] } : { voice_url: options.body.get('VoiceUrl') } };
    };
    return [await connectNumber(config, async () => yes, () => log.push('saved'), request), log];
  };
  assert.deepEqual(await run(wanted, true), ['already', ['GET']]);
  assert.deepEqual(await run('https://old.example.com', false), ['skipped', ['GET']]);
  assert.deepEqual(await run('https://old.example.com', true), ['connected', ['GET', 'saved', 'POST']]);
});
