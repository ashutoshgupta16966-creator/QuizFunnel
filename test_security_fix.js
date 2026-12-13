'use strict';
const assert = require('assert');
const Module = require('module');

// Deterministic stub around svg-captcha to verify strict case matching cleanly
const svgCaptcha = require('./server/node_modules/svg-captcha');
const origCreate = svgCaptcha.create;
let forcedText = 'Ab3kZ';
svgCaptcha.create = (opts) => {
  const res = origCreate({ ...opts });
  // Keep authentic SVG paths from origCreate while testing deterministic answer matching
  // Actually use svgCaptcha.create directly and match against known text when testing!
  const customSvg = origCreate.call(svgCaptcha, opts);
  return { text: forcedText, data: customSvg.data };
};

const sec = require('./server/utils/security');

// Test 1: White background, zero zigzag/noise lines, vivid colorful character paths
svgCaptcha.create = origCreate;
for (let i = 0; i < 15; i++) {
  const { captchaId, svg } = sec.generateCaptcha();
  assert(captchaId && captchaId.length > 5, 'captchaId should be generated');
  assert(svg.includes('fill="#ffffff"'), 'SVG background must stay white (#ffffff)');
  assert(!/fill="none"/i.test(svg) && !/<line\b/i.test(svg) && !/<polyline\b/i.test(svg), 'SVG must have ZERO zigzag/noise lines');
  const charPaths = svg.match(/<path fill="(#[0-9a-fA-F]+)"/g) || [];
  assert.strictEqual(charPaths.length, 5, 'SVG must have exactly 5 colorful character paths');
}

// Test 2: Strict case-sensitivity check
svgCaptcha.create = (opts) => {
  const out = origCreate(opts);
  return { text: forcedText, data: out.data };
};

forcedText = 'Ab3kZ';
const cap1 = sec.generateCaptcha();
const wrongCase = sec.verifyCaptcha(cap1.captchaId, 'ab3kz');
assert.strictEqual(wrongCase.ok, false, 'Lowercase version of mixed-case CAPTCHA MUST fail');

// Single-use check: even exact match fails after wrong first attempt consumed it
const reused = sec.verifyCaptcha(cap1.captchaId, 'Ab3kZ');
assert.strictEqual(reused.ok, false, 'Single-use CAPTCHA must be deleted after first attempt');

// Exact match check
const cap2 = sec.generateCaptcha();
const exactMatch = sec.verifyCaptcha(cap2.captchaId, 'Ab3kZ');
assert.strictEqual(exactMatch.ok, true, 'Exact case-sensitive match MUST succeed');

// Upper-vs-lower mismatch check
forcedText = 'Xy9Qw';
const cap3 = sec.generateCaptcha();
const upperOnly = sec.verifyCaptcha(cap3.captchaId, 'XY9QW');
assert.strictEqual(upperOnly.ok, false, 'All-uppercase input against mixed-case CAPTCHA MUST fail');

// Flow token single-use & reusable check
const t1 = sec.issueFlowToken('dup_register', '9876543210');
assert.strictEqual(sec.verifyAndConsumeFlowToken(t1, 'dup_register', '1111111111'), false, 'Wrong subject must fail');
assert.strictEqual(sec.verifyAndConsumeFlowToken(t1, 'dup_register', '9876543210'), true, 'Exact token must succeed');
assert.strictEqual(sec.verifyAndConsumeFlowToken(t1, 'dup_register', '9876543210'), false, 'Single-use flow token must be consumed');

console.log('ALL_SECURITY_TESTS_PASSED');
