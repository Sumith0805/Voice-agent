import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, parseCount, parseVehicle, parsePhone, parseName, normalizePhone, parseLanguage, parseYesNo } from '../src/nlu.js';

test('triggers: mixed speech and scripts', () => {
  for (const s of ['Bhai accident ho gaya', 'HELP!', 'एक्सीडेंट हो गया', 'मदद करो', 'ప్రమాదం జరిగింది', 'bachao bachao'])
    assert.equal(analyze(s).trigger, true, s);
  assert.equal(analyze('good morning').trigger, false);
});

test('cancel: strong vs weak', () => {
  assert.equal(analyze('cancel').cancel.strong, true);
  assert.equal(analyze('ruko bhai').cancel.strong, true);
  assert.equal(analyze('कैंसिल').cancel.strong, true);
  assert.equal(analyze('క్యాన్సిల్').cancel.strong, true);
  const a = analyze('no one is hurt');
  assert.equal(a.cancel.strong, false); // "no one" must not auto-cancel before countdown
});

test('count in en/hi/te/digits', () => {
  assert.deepEqual(parseCount('two people'), { count: 2, many: false });
  assert.equal(parseCount('teen log').count, 3);
  assert.equal(parseCount('3 log ghayal').count, 3);
  assert.equal(parseCount('५').count, 5);
  assert.equal(parseCount('दो लोग').count, 2);
  assert.equal(parseCount('ఇద్దరు').count, 2);
  assert.equal(parseCount('koi nahi').count, 0);
  assert.equal(parseCount('no one').count, 0);
  assert.equal(parseCount('bahut saare').many, true);
  assert.equal(parseCount('blah').count, null);
});

test('vehicle: first mentioned wins', () => {
  assert.equal(parseVehicle('bike ka accident hua').vehicle, 'bike');
  assert.equal(parseVehicle('truck ne car ko maara').vehicle, 'truck');
  assert.deepEqual(parseVehicle('truck ne car ko maara').vehicles, ['truck', 'car']);
  assert.equal(parseVehicle('ऑटो पलट गया').vehicle, 'auto');
  assert.equal(parseVehicle('కారు ప్రమాదం').vehicle, 'car');
  assert.equal(parseVehicle('hello').vehicle, null);
});

test('phone: digits, words, double', () => {
  assert.equal(normalizePhone('98765 43210'), '+919876543210');
  assert.equal(normalizePhone('+91-98765-43210'), '+919876543210');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(parsePhone('nine eight seven six five four three two one zero'), '+919876543210');
  assert.equal(parsePhone('double nine eight seven six five four three two one'), '+919987654321');
  assert.equal(parsePhone('98765 43210'), '+919876543210');
});

test('name, language, yes/no', () => {
  assert.equal(parseName('mera naam rahul hai'), 'Rahul');
  assert.equal(parseName('my name is ravi kumar'), 'Ravi Kumar');
  assert.equal(parseLanguage('Telugu please'), 'te');
  assert.equal(parseLanguage('हिंदी'), 'hi');
  assert.equal(parseYesNo('haan'), true);
  assert.equal(parseYesNo('nahi'), false);
});

test('inline info in trigger utterance', () => {
  const a = analyze('bike accident ho gaya, 2 log ghayal, khoon beh raha hai');
  assert.equal(a.vehicle, 'bike');
  assert.equal(a.injured.count, 2);
  assert.ok(a.flags.includes('bleeding'));
});
