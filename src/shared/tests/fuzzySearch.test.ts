import assert from 'node:assert/strict';

import { test } from 'vitest';

import {
  matchesAnyFuzzyField,
  matchesFuzzyQuery,
  scoreAnyFuzzyField,
  scoreFuzzyMatch,
} from '@/shared/fuzzySearch';

test('empty and whitespace queries always match cleanly', () => {
  assert.equal(matchesFuzzyQuery('杰尼龟', ''), true);
  assert.equal(matchesFuzzyQuery('杰尼龟', '   '), true);
  assert.equal(matchesFuzzyQuery(null, ''), true);
  assert.equal(matchesFuzzyQuery(null, 'jng'), false);
  assert.equal(matchesAnyFuzzyField([null, undefined, ''], 'abc'), false);
  assert.equal(matchesAnyFuzzyField([null, undefined], '  '), true);
});

test('supports full pinyin, pinyin initials, space-separated names, and polyphones', () => {
  // Full pinyin
  assert.equal(matchesFuzzyQuery('杰尼龟', 'jienigui'), true);
  assert.equal(matchesFuzzyQuery('皮卡丘', 'pikaqiu'), true);
  assert.equal(matchesFuzzyQuery('星期五 · high', 'xingqiwu'), true);

  // Pinyin initials
  assert.equal(matchesFuzzyQuery('杰尼龟', 'jng'), true);
  assert.equal(matchesFuzzyQuery('皮卡丘', 'pkq'), true);
  assert.equal(matchesFuzzyQuery('星期五 · high', 'xqw'), true);
  assert.equal(matchesFuzzyQuery('工程 1 号', 'gc1'), true);
  assert.equal(matchesFuzzyQuery('工程 1 号', 'gongcheng1'), true);

  // Polyphones (多音字)
  assert.equal(matchesFuzzyQuery('重庆', 'cq'), true);
  assert.equal(matchesFuzzyQuery('重庆', 'chongqing'), true);
  assert.equal(matchesFuzzyQuery('重要', 'zy'), true);
  assert.equal(matchesFuzzyQuery('银行', 'yh'), true);
  assert.equal(matchesFuzzyQuery('行走', 'xz'), true);

  // Non-matching pinyin should return false
  assert.equal(matchesFuzzyQuery('杰尼龟', 'pkq'), false);
  assert.equal(matchesFuzzyQuery('皮卡丘', 'jienigui'), false);
});

test('supports mixed Chinese + pinyin tokens', () => {
  assert.equal(matchesFuzzyQuery('杰尼龟', '杰ng'), true);
  assert.equal(matchesFuzzyQuery('杰尼龟', '杰ni'), true);
  assert.equal(matchesFuzzyQuery('卡咪龟', 'km龟'), true);
  assert.equal(matchesFuzzyQuery('星期五', '星期w'), true);
  assert.equal(matchesFuzzyQuery('工程 1 号', '工程1'), true);
  assert.equal(matchesFuzzyQuery('杰尼龟', '皮ng'), false);
});

test('supports ASCII subsequence fuzzy matching and 1-edit typo tolerance', () => {
  // Subsequence fuzzy matching
  assert.equal(matchesFuzzyQuery('task-management', 'tmg'), true);
  assert.equal(matchesFuzzyQuery('group-chat', 'gch'), true);
  assert.equal(matchesFuzzyQuery('PokemonEvolutionModal.tsx', 'pem'), true);

  // 1-edit typo tolerance (deletion, substitution, insertion, adjacent transposition)
  assert.equal(matchesFuzzyQuery('Pikachu', 'pikchu'), true);
  assert.equal(matchesFuzzyQuery('Pikachu', 'pikcahu'), true);
  assert.equal(matchesFuzzyQuery('friday', 'fridy'), true);
  assert.equal(matchesFuzzyQuery('friday', 'freiday'), true);
  assert.equal(matchesFuzzyQuery('friday', 'priday'), true);

  // Distant/unrelated strings do not falsely match, and pure numeric IDs stay exact (no 1-digit typo bleed)
  assert.equal(matchesFuzzyQuery('Bulbasaur', 'pikchu'), false);
  assert.equal(matchesFuzzyQuery('Squirtle', 'zzz'), false);
  assert.equal(matchesFuzzyQuery('#0493', '#0493'), true);
  assert.equal(matchesFuzzyQuery('#0492', '#0493'), false);
});

test('supports multi-word AND queries across multiple fields and relevance scoring', () => {
  const fields = ['工程 1 号', '工程全栈', 'Agent 任务管理系统', '杰尼龟', 'MacBook'];

  assert.equal(matchesAnyFuzzyField(fields, 'gc1 jng'), true);
  assert.equal(matchesAnyFuzzyField(fields, 'gc rwgl'), true);
  assert.equal(matchesAnyFuzzyField(fields, '工程 mac'), true);
  assert.equal(matchesAnyFuzzyField(fields, 'gc1 pkq'), false);

  // Relevance scoring ranks exact/prefix higher than pinyin/fuzzy/typo
  const exactScore = scoreFuzzyMatch('Pikachu', 'pikachu');
  const prefixScore = scoreFuzzyMatch('Pikachu', 'pika');
  const typoScore = scoreFuzzyMatch('Pikachu', 'pikchu');
  assert.ok(exactScore > prefixScore && prefixScore > typoScore && typoScore > 0);

  const multiFieldScore = scoreAnyFuzzyField(fields, 'xqw');
  assert.equal(multiFieldScore, 0);
  assert.ok(scoreAnyFuzzyField(fields, 'gc1 jng') > 0);
});
