import test from 'node:test';
import assert from 'node:assert/strict';
import {iconCandidates} from '../apps/api/src/site-icon.service.js';

test('icona dell’app: prima l’icona grande dichiarata dal sito, poi /favicon.ico', ()=>{
 const html='<head><link rel="icon" href="/favicon-16.png" sizes="16x16"><link rel="apple-touch-icon" href="/apple.png"><link rel="stylesheet" href="/a.css"></head>';
 assert.deepEqual(iconCandidates(html,'https://app.example/area/'),['https://app.example/apple.png','https://app.example/favicon-16.png','https://app.example/favicon.ico']);
 assert.deepEqual(iconCandidates('','https://app.example/'),['https://app.example/favicon.ico']);
});
