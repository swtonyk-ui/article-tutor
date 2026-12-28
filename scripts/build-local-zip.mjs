#!/usr/bin/env node
// Builds downloads/ArticleTutor-Local.zip — 100% standalone local Windows/Mac package
// Zero external domain / Cloudflare Worker calls; runs strictly on 127.0.0.1.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT_DIR = path.join(ROOT, 'downloads');
const OUT_ZIP = path.join(OUT_DIR, 'ArticleTutor-Local.zip');
const STAGE = path.join(ROOT, '.tmp-local-pkg');
const PKG = path.join(STAGE, 'ArticleTutor-Local');

fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(path.join(PKG, 'pdfjs'), { recursive: true });
fs.mkdirSync(path.join(PKG, 'samples'), { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

// 1. Local-only index.html: force SOLO = true and strip IMAGE_PROXY_URL completely
let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
if (!html.includes('const SOLO =') || !html.includes('const IMAGE_PROXY_URL =')) {
  throw new Error('Could not find SOLO or IMAGE_PROXY_URL in index.html');
}
html = html.replace(
  /const SOLO = [^\n]+/,
  'const SOLO = true; // 로컬 단독 실행 모드 (외부 도메인·중계 서버 미사용)',
);
html = html.replace(
  /const IMAGE_PROXY_URL = [^\n]+/,
  "const IMAGE_PROXY_URL = ''; // 로컬 전용: 외부 중계 서버 미사용 (Wikipedia/Commons 직접 검색)",
);
// Strip swtonyk.workers.dev from CSP connect-src too if desired; keep *.workers.dev removed for extra peace of mind
html = html.replace(/\s*https:\/\/\*\.workers\.dev/g, '');
fs.writeFileSync(path.join(PKG, 'index.html'), html, 'utf8');

// 2. Copy static assets
for (const rel of [
  'logo.svg',
  'icon.png',
  'pdfjs/LICENSE',
  'pdfjs/pdf.min.mjs',
  'pdfjs/pdf.worker.min.mjs',
  'samples/pdac-ct-ccby.json',
]) {
  fs.copyFileSync(path.join(ROOT, rel), path.join(PKG, rel));
}

// 3. Windows launcher (PowerShell built-in HttpListener — zero Python/Node required, 127.0.0.1 only)
const winPs1 = `$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$listener = $null
$port = 8765
for ($p = 8765; $p -le 8795; $p++) {
  try {
    $l = New-Object System.Net.HttpListener
    $l.Prefixes.Add("http://127.0.0.1:$p/")
    $l.Start()
    $listener = $l
    $port = $p
    break
  } catch {}
}
if (-not $listener) {
  Write-Host "사용 가능한 로컬 포트(8765~8795)를 찾지 못했습니다." -ForegroundColor Red
  Read-Host "엔터를 눌러 닫기"
  exit 1
}
$mime = @{
  '.html' = 'text/html; charset=utf-8'
  '.js'   = 'application/javascript; charset=utf-8'
  '.mjs'  = 'application/javascript; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'
  '.svg'  = 'image/svg+xml'
  '.png'  = 'image/png'
  '.jpg'  = 'image/jpeg'
  '.css'  = 'text/css; charset=utf-8'
  '.txt'  = 'text/plain; charset=utf-8'
}
$url = "http://127.0.0.1:$port/?solo"
Write-Host ""
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host "  Article Tutor 로컬 단독 실행 중" -ForegroundColor Cyan
Write-Host "  주소: $url" -ForegroundColor Green
Write-Host "  (이 창을 닫으면 종료됩니다. 외부 서버를 거치지 않습니다.)"
Write-Host "==============================================" -ForegroundColor Cyan
Start-Process $url
try {
  while ($listener.IsListening) {
    $ctx = $listener.GetContext()
    $reqPath = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath)
    if ($reqPath -eq '/' -or $reqPath -eq '') { $reqPath = '/index.html' }
    $rel = $reqPath.TrimStart('/').Replace('/', '\\')
    $full = [IO.Path]::GetFullPath((Join-Path $root $rel))
    $res = $ctx.Response
    if ($full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path $full -PathType Leaf)) {
      $ext = [IO.Path]::GetExtension($full).ToLowerInvariant()
      $res.ContentType = if ($mime.ContainsKey($ext)) { $mime[$ext] } else { 'application/octet-stream' }
      $bytes = [IO.File]::ReadAllBytes($full)
      $res.ContentLength64 = $bytes.Length
      $res.OutputStream.Write($bytes, 0, $bytes.Length)
    } else {
      $res.StatusCode = 404
    }
    $res.OutputStream.Close()
  }
} finally {
  $listener.Stop()
}
`;
fs.writeFileSync(path.join(PKG, 'local-server.ps1'), '\uFEFF' + winPs1.replace(/\n/g, '\r\n'), 'utf8');

const winBat = `@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0local-server.ps1"
`;
fs.writeFileSync(path.join(PKG, '실행_Windows.bat'), winBat.replace(/\n/g, '\r\n'), 'utf8');

// 4. macOS launcher (built-in python3, strictly bound to 127.0.0.1 with proper .mjs MIME type)
const macCmd = `#!/bin/bash
cd "$(dirname "$0")" || exit 1
if ! command -v python3 >/dev/null 2>&1; then
  echo "python3가 필요합니다. 터미널에서 xcode-select --install 실행 후 다시 열어 주세요."
  read -r -p "엔터를 눌러 닫기..."
  exit 1
fi
exec python3 - <<'PY'
import functools, http.server, mimetypes, os, socketserver, subprocess, threading, time

mimetypes.add_type('application/javascript', '.mjs')
mimetypes.add_type('application/javascript', '.js')

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.mjs': 'application/javascript; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.html': 'text/html; charset=utf-8',
    }
    def log_message(self, fmt, *args):
        pass

class Server(socketserver.TCPServer):
    allow_reuse_address = True

srv = None
port = 8765
for p in range(8765, 8796):
    try:
        srv = Server(('127.0.0.1', p), functools.partial(Handler, directory=os.getcwd()))
        port = p
        break
    except OSError:
        continue

if srv is None:
    raise SystemExit('사용 가능한 로컬 포트(8765~8795)를 찾지 못했습니다.')

url = f'http://127.0.0.1:{port}/?solo'
print('\\n==============================================')
print('  Article Tutor 로컬 단독 실행 중')
print(f'  주소: {url}')
print('  (이 창을 닫거나 Ctrl+C를 누르면 종료됩니다.)')
print('  외부 도메인·중계 서버를 전혀 거치지 않습니다.')
print('==============================================\\n')

threading.Timer(0.4, lambda: subprocess.run(['open', url], check=False)).start()
try:
    srv.serve_forever()
except KeyboardInterrupt:
    pass
finally:
    srv.server_close()
PY
`;
fs.writeFileSync(path.join(PKG, '실행_Mac.command'), macCmd, { encoding: 'utf8', mode: 0o755 });

// 5. Simple Korean README
const readmeTxt = `Article Tutor — 로컬 단독 실행 버전 (Windows / Mac)
======================================================

이 폴더는 외부 도메인(article.euihak.com)이나 중계 서버를 전혀 거치지 않고
내 컴퓨터(127.0.0.1) 안에서만 단독 실행되는 버전입니다.

[실행 방법]
1. 압축(ZIP)을 반드시 먼저 풀어주세요. (압축 파일 안에서 바로 실행하면 안 됩니다.)
2. Windows: '실행_Windows.bat' 더블클릭 → 브라우저가 자동으로 열립니다.
3. Mac: '실행_Mac.command'를 처음 1번만 [우클릭 → 열기]로 실행하세요.
   (이후부터는 더블클릭으로 바로 열립니다.)

[보안 안내]
- 올린 PDF, 번역, 메모, API 키는 내 컴퓨터 브라우저(IndexedDB/localStorage)에만 저장됩니다.
- AI 번역·해설 시 내가 입력한 공식 AI 회사(Google Gemini, Claude, OpenAI, OpenRouter, Groq) 서버와만 직접 통신합니다.
- 참고 사진 검색은 영어 Wikipedia / Wikimedia Commons와만 직접 통신합니다.
`;
fs.writeFileSync(path.join(PKG, '사용법.txt'), readmeTxt.replace(/\n/g, '\r\n'), 'utf8');

// 6. Zip cleanly
fs.rmSync(OUT_ZIP, { force: true });
execFileSync('zip', ['-r', '-9', OUT_ZIP, 'ArticleTutor-Local'], { cwd: STAGE, stdio: 'inherit' });
fs.rmSync(STAGE, { recursive: true, force: true });

const bytes = fs.statSync(OUT_ZIP).size;
console.log(`Built ${OUT_ZIP} (${(bytes / 1024).toFixed(1)} KB)`);
