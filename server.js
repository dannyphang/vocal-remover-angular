const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec, spawn } = require('child_process');
const https = require('https');
const os = require('os');

const PORT = process.env.PORT || 8000;
const DIRECTORY = __dirname;
const STEMS_DIR = path.join(os.tmpdir(), 'sonix_stems');

// Ensure stems directory exists
if (!fs.existsSync(STEMS_DIR)) {
    fs.mkdirSync(STEMS_DIR, { recursive: true });
}

// Dynamically add typical macOS python user binary paths to process.env.PATH
const homeDir = process.env.HOME || process.env.USERPROFILE || '/Users/dannyphang';
const pythonVersions = ['3.8', '3.9', '3.10', '3.11', '3.12'];
let extraPaths = [];
pythonVersions.forEach(ver => {
    const p = path.join(homeDir, 'Library/Python', ver, 'bin');
    if (fs.existsSync(p)) {
        extraPaths.push(p);
    }
});
if (extraPaths.length > 0) {
    process.env.PATH = extraPaths.join(path.delimiter) + path.delimiter + process.env.PATH;
    console.log(`[SONIX SERVER] Dynamically added paths to environment:`, extraPaths);
}

// Helper to check if a binary is globally executable in the terminal
function which(bin, callback) {
    exec(`which ${bin}`, (err, stdout) => {
        if (err || !stdout.trim()) return callback(null);
        callback(stdout.trim());
    });
}

// Native multipart buffer parser
function parseMultipart(buffer, boundary) {
    const parts = [];
    const boundaryBuffer = Buffer.from('--' + boundary);
    let start = 0;
    
    while (true) {
        const index = buffer.indexOf(boundaryBuffer, start);
        if (index === -1) break;
        
        if (start !== 0) {
            // Extract the part buffer (excluding trailing \r\n)
            const partBuffer = buffer.slice(start, index - 2);
            parts.push(partBuffer);
        }
        
        start = index + boundaryBuffer.length;
    }
    
    const result = { file: null, filename: 'temp_input.mp3', engine: 'local_ffmpeg', token: '' };
    
    parts.forEach(part => {
        const headerEnd = part.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        
        const headers = part.slice(0, headerEnd).toString('utf8');
        const body = part.slice(headerEnd + 4);
        
        if (headers.includes('name="file"') && headers.includes('filename=')) {
            result.file = body;
            const match = headers.match(/filename="([^"]+)"/);
            if (match) result.filename = match[1];
        } else if (headers.includes('name="engine"')) {
            result.engine = body.toString('utf8').trim();
        } else if (headers.includes('name="token"')) {
            result.token = body.toString('utf8').trim();
        }
    });
    
    return result;
}

// Upload file to tmpfiles.org
function uploadToTmpfiles(filePath, callback, errorCallback) {
    console.log(`\n[SONIX API] Uploading ${path.basename(filePath)} to tmpfiles.org for Replicate...`);
    const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW';
    const fileContent = fs.readFileSync(filePath);
    const filename = path.basename(filePath);
    
    const parts = [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        fileContent,
        Buffer.from(`\r\n--${boundary}--\r\n`)
    ];
    
    const body = Buffer.concat(parts);
    
    const options = {
        method: 'POST',
        headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
        }
    };
    
    const req = https.request('https://tmpfiles.org/api/v1/upload', options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
            try {
                const resData = JSON.parse(data);
                if (resData.status !== 'success') return errorCallback(new Error(resData.message || "Upload failed."));
                const uploadUrl = resData.data.url.replace('https://tmpfiles.org/', 'https://tmpfiles.org/dl/');
                console.log(`[SONIX API] Direct public link generated: ${uploadUrl}`);
                callback(uploadUrl);
            } catch (err) {
                errorCallback(new Error("Failed to parse tmpfiles response: " + data));
            }
        });
    });
    
    req.on('error', errorCallback);
    req.write(body);
    req.end();
}

// Request Replicate API HTDemucs
function runReplicateDemucs(uploadUrl, token, callback, errorCallback) {
    console.log("[SONIX API] Launching Replicate Cloud HTDemucs (Studio-Grade GPU)...");
    const payload = JSON.stringify({
        version: "25a173108cff36ef9f80f854c162d01df9e6528be175794b81158fa03836d953",
        input: {
            audio: uploadUrl,
            model_name: "htdemucs",
            stem: "vocals"
        }
    });
    
    const options = {
        method: 'POST',
        headers: {
            'Authorization': `Token ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0'
        }
    };
    
    const req = https.request('https://api.replicate.com/v1/predictions', options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
            try {
                const pred = JSON.parse(data);
                if (pred.error || pred.detail) return errorCallback(new Error(pred.error || pred.detail));
                const predId = pred.id;
                console.log(`[SONIX API] Replicate job created. ID: ${predId}`);
                pollReplicate(predId, token, callback, errorCallback);
            } catch (err) {
                errorCallback(new Error("Failed to parse Replicate prediction response: " + data));
            }
        });
    });
    
    req.on('error', errorCallback);
    req.write(payload);
    req.end();
}

function pollReplicate(predId, token, callback, errorCallback) {
    const options = {
        headers: {
            'Authorization': `Token ${token}`,
            'User-Agent': 'Mozilla/5.0'
        }
    };
    
    const checkStatus = () => {
        https.get(`https://api.replicate.com/v1/predictions/${predId}`, options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const statusData = JSON.parse(data);
                    const status = statusData.status;
                    console.log(`[SONIX API] Replicate Status: ${status}`);
                    
                    if (status === 'succeeded') {
                        callback(statusData.output);
                    } else if (status === 'failed' || status === 'canceled') {
                        errorCallback(new Error(`Replicate failed: ${statusData.error || 'Unknown error'}`));
                    } else {
                        setTimeout(checkStatus, 2000);
                    }
                } catch (err) {
                    errorCallback(new Error("Failed to parse Replicate status: " + data));
                }
            });
        }).on('error', errorCallback);
    };
    
    setTimeout(checkStatus, 2000);
}

function downloadFile(url, destPath, callback, errorCallback) {
    const file = fs.createWriteStream(destPath);
    https.get(url, (res) => {
        res.pipe(file);
        file.on('finish', () => {
            file.close(callback);
        });
    }).on('error', (err) => {
        fs.unlink(destPath, () => {});
        errorCallback(err);
    });
}

// Static files server Content-Types map
const MIME_TYPES = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4'
};

const server = http.createServer((req, res) => {
    // Enable CORS for development
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, ngrok-skip-browser-warning',
            'Access-Control-Max-Age': '86400'
        });
        res.end();
        return;
    }

    // POST /api/separate
    if (req.url === '/api/separate' && req.method === 'POST') {
        let contentType = req.headers['content-type'] || '';
        let boundaryMatch = contentType.match(/boundary=([^;]+)/);
        if (!boundaryMatch) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ status: 'error', message: 'Missing boundary in multipart payload' }));
            return;
        }
        
        const boundary = boundaryMatch[1];
        let chunks = [];
        
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const parsed = parseMultipart(buffer, boundary);
            
            if (!parsed.file) {
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({ status: 'error', message: 'No file buffer uploaded' }));
                return;
            }
            
            const songName = path.basename(parsed.filename, path.extname(parsed.filename));
            const songOutputDir = path.join(STEMS_DIR, songName);
            
            if (!fs.existsSync(songOutputDir)) {
                fs.mkdirSync(songOutputDir, { recursive: true });
            }
            
            const inputPath = path.join(STEMS_DIR, parsed.filename);
            fs.writeFileSync(inputPath, parsed.file);
            
            console.log(`\n[SONIX API] Upload received: ${parsed.filename}`);
            console.log(`[SONIX API] Selected engine: ${parsed.engine}`);
            
            let separatedVocals = null;
            let separatedInst = null;
            
            // ==========================================
            // METHOD A: REPLICATE CLOUD HTDEMUCS
            // ==========================================
            if (parsed.engine === 'cloud_replicate') {
                if (!parsed.token) {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                    res.end(JSON.stringify({ status: 'error', message: 'Replicate API Token is missing. Please enter your Replicate Token in the input box to separate!' }));
                    return;
                }
                
                uploadToTmpfiles(inputPath, (uploadUrl) => {
                    runReplicateDemucs(uploadUrl, parsed.token, (output) => {
                        let vocalsUrl = null;
                        let instUrl = null;
                        
                        if (output && typeof output === 'object' && !Array.isArray(output)) {
                            vocalsUrl = output.vocals;
                            instUrl = output.accompaniment || output.other || output.no_vocals;
                        } else if (Array.isArray(output)) {
                            output.forEach(url => {
                                if (url.toLowerCase().includes('vocals') && !url.toLowerCase().includes('no_vocals')) {
                                    vocalsUrl = url;
                                } else {
                                    instUrl = url;
                                }
                            });
                        }
                        
                        if (vocalsUrl && instUrl) {
                            const vocalsWav = path.join(songOutputDir, 'vocals.wav');
                            const instWav = path.join(songOutputDir, 'accompaniment.wav');
                            
                            console.log(`[SONIX API] Downloading isolated vocal stem...`);
                            downloadFile(vocalsUrl, vocalsWav, () => {
                                console.log(`[SONIX API] Downloading isolated instrumental stem...`);
                                downloadFile(instUrl, instWav, () => {
                                    separatedVocals = `/stems/${songName}/vocals.wav`;
                                    separatedInst = `/stems/${songName}/accompaniment.wav`;
                                    console.log("[SONIX API] Replicate AI Separation complete! WAV files downloaded.");
                                    
                                    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                    res.end(JSON.stringify({
                                        status: 'success',
                                        method: 'cloud_replicate',
                                        vocals: separatedVocals,
                                        instrumental: separatedInst
                                    }));
                                }, (err) => {
                                    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                    res.end(JSON.stringify({ status: 'error', message: `Instrumental download error: ${err.message}` }));
                                });
                            }, (err) => {
                                res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                res.end(JSON.stringify({ status: 'error', message: `Vocals download error: ${err.message}` }));
                            });
                        } else {
                            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                            res.end(JSON.stringify({ status: 'error', message: 'Replicate output links are incomplete.' }));
                        }
                    }, (err) => {
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                        res.end(JSON.stringify({ status: 'error', message: `Replicate AI error: ${err.message}` }));
                    });
                }, (err) => {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                    res.end(JSON.stringify({ status: 'error', message: `TmpFiles upload error: ${err.message}` }));
                });
                return;
            }
            
            // ==========================================
            // METHOD B: LOCAL DEEP LEARNING (META DEMUCS)
            // ==========================================
            if (parsed.engine === 'local_demucs') {
                which('demucs', (demucsBin) => {
                    if (demucsBin) {
                        console.log(`[SONIX API] Local Demucs detected at: ${demucsBin}`);
                        console.log("[SONIX API] Launching Local Deep Learning AI separation (Free & Offline)...");
                        
                        const proc = spawn(demucsBin, ['--two-stems=vocals', '-o', STEMS_DIR, inputPath]);
                        
                        proc.on('close', (code) => {
                            if (code === 0) {
                                // Scan files recursively in songOutputDir or STEMS_DIR to find vocals.wav
                                // Demucs puts outputs in STEMS_DIR/htdemucs/songName/
                                const htdemucsDir = path.join(STEMS_DIR, 'htdemucs', songName);
                                const vocalsWav = path.join(htdemucsDir, 'vocals.wav');
                                const noVocalsWav = path.join(htdemucsDir, 'no_vocals.wav');
                                
                                if (fs.existsSync(vocalsWav) && fs.existsSync(noVocalsWav)) {
                                    // Move/Copy them directly to songOutputDir for clean local API URL serving
                                    fs.copyFileSync(vocalsWav, path.join(songOutputDir, 'vocals.wav'));
                                    fs.copyFileSync(noVocalsWav, path.join(songOutputDir, 'accompaniment.wav'));
                                    
                                    separatedVocals = `/stems/${songName}/vocals.wav`;
                                    separatedInst = `/stems/${songName}/accompaniment.wav`;
                                    console.log("[SONIX API] Local Demucs Separation complete!");
                                    
                                    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                    res.end(JSON.stringify({
                                        status: 'success',
                                        method: 'local_demucs',
                                        vocals: separatedVocals,
                                        instrumental: separatedInst
                                    }));
                                } else {
                                    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                    res.end(JSON.stringify({ status: 'error', message: 'Could not find generated Demucs wav stems.' }));
                                }
                            } else {
                                res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                res.end(JSON.stringify({ status: 'error', message: 'Local Demucs executable exited with an error.' }));
                            }
                        });
                    } else {
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                        res.end(JSON.stringify({ status: 'error', message: 'Local Demucs installation not detected. Please use the Cloud options or run "pip3 install demucs" in your terminal.' }));
                    }
                });
                return;
            }
            
            // ==========================================
            // METHOD C: LOCAL OFFLINE FFMEPG OUT-OF-PHASE
            // ==========================================
            console.log("[SONIX API] Running Local DSP Out-of-Phase Subtraction...");
            which('ffmpeg', (ffmpegBin) => {
                if (ffmpegBin) {
                    const vocalsWav = path.join(songOutputDir, 'vocals.wav');
                    const instWav = path.join(songOutputDir, 'accompaniment.wav');
                    
                    const cmdInst = spawn(ffmpegBin, ['-y', '-i', inputPath, '-af', 'pan=stereo|c0=c0-c1|c1=c1-c0', instWav]);
                    cmdInst.on('close', (code1) => {
                        const cmdVocals = spawn(ffmpegBin, ['-y', '-i', inputPath, '-af', 'pan=mono|c0=0.5*c0+0.5*c1,bandpass=f=1500:width=3000', vocalsWav]);
                        cmdVocals.on('close', (code2) => {
                            if (code1 === 0 && code2 === 0) {
                                separatedVocals = `/stems/${songName}/vocals.wav`;
                                separatedInst = `/stems/${songName}/accompaniment.wav`;
                                console.log("[SONIX API] Local Offline DSP Stems created via FFmpeg!");
                                
                                res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                res.end(JSON.stringify({
                                    status: 'success',
                                    method: 'ffmpeg_dsp',
                                    vocals: separatedVocals,
                                    instrumental: separatedInst
                                }));
                            } else {
                                res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                                res.end(JSON.stringify({ status: 'error', message: 'Local FFmpeg processing exited with an error.' }));
                            }
                        });
                    });
                } else {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                    res.end(JSON.stringify({ status: 'error', message: 'Local offline FFmpeg not found. Please try Replicate Demucs in the Cloud!' }));
                }
            });
        });
        return;
    }

    // POST /api/transcribe
    if (req.url === '/api/transcribe' && req.method === 'POST') {
        let contentType = req.headers['content-type'] || '';
        let boundaryMatch = contentType.match(/boundary=([^;]+)/);
        if (!boundaryMatch) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ status: 'error', message: 'Missing boundary in multipart payload' }));
            return;
        }
        
        const boundary = boundaryMatch[1];
        let chunks = [];
        
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const parsed = parseMultipart(buffer, boundary);
            
            if (!parsed.file) {
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({ status: 'error', message: 'No file buffer uploaded' }));
                return;
            }
            
            const tmpAudio = path.join(os.tmpdir(), parsed.filename || `tmp_${Date.now()}.mp3`);
            fs.writeFileSync(tmpAudio, parsed.file);
            
            console.log(`\n[SONIX API] Transcription requested: ${parsed.filename}`);
            
            const pythonScript = path.join(__dirname, 'transcribe.py');
            exec(`python3 "${pythonScript}" "${tmpAudio}"`, (error, stdout, stderr) => {
                try { fs.unlinkSync(tmpAudio); } catch(e) {}
                
                if (error) {
                    console.error("[SONIX API] Transcription error:", stderr);
                    res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                    res.end(JSON.stringify({ status: 'error', error: stderr || error.message }));
                    return;
                }
                
                try {
                    const result = JSON.parse(stdout);
                    if (result.status === 'success' && result.syncedLyrics) {
                        const songName = path.basename(parsed.filename, path.extname(parsed.filename));
                        const songOutputDir = path.join(STEMS_DIR, songName);
                        if (!fs.existsSync(songOutputDir)) {
                            fs.mkdirSync(songOutputDir, { recursive: true });
                        }
                        const lrcPath = path.join(songOutputDir, 'lyrics.lrc');
                        fs.writeFileSync(lrcPath, result.syncedLyrics);
                        console.log(`[SONIX API] Saved lyrics to ${lrcPath}`);
                        
                        // Also save to htdemucs folder if the user separated stems with local demucs
                        const htdemucsDir = path.join(STEMS_DIR, 'htdemucs', songName);
                        if (fs.existsSync(htdemucsDir)) {
                            fs.writeFileSync(path.join(htdemucsDir, 'lyrics.lrc'), result.syncedLyrics);
                            console.log(`[SONIX API] Also saved lyrics to ${path.join(htdemucsDir, 'lyrics.lrc')}`);
                        }
                    }
                } catch(e) {
                    console.error("[SONIX API] Failed to parse JSON or save LRC:", e);
                }
                
                res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(stdout);
            });
        });
        return;
    }

    // POST /api/cleanup
    if (req.url === '/api/cleanup' && req.method === 'POST') {
        let chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            try {
                const body = JSON.parse(Buffer.concat(chunks).toString());
                if (body.songName) {
                    const songOutputDir = path.join(STEMS_DIR, body.songName);
                    if (fs.existsSync(songOutputDir)) {
                        fs.rmSync(songOutputDir, { recursive: true, force: true });
                        console.log(`[SONIX API] Cleaned up temporary files for: ${body.songName}`);
                    }
                }
                res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({ status: 'success' }));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({ status: 'error', message: 'Invalid payload' }));
            }
        });
        return;
    }

    // POST /api/save-lyrics
    if (req.url === '/api/save-lyrics' && req.method === 'POST') {
        let chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            try {
                const body = JSON.parse(Buffer.concat(chunks).toString());
                if (body.songName && typeof body.lrcText === 'string') {
                    const songOutputDir = path.join(STEMS_DIR, body.songName);
                    if (!fs.existsSync(songOutputDir)) {
                        fs.mkdirSync(songOutputDir, { recursive: true });
                    }
                    fs.writeFileSync(path.join(songOutputDir, 'lyrics.lrc'), body.lrcText);
                    
                    const htdemucsDir = path.join(STEMS_DIR, 'htdemucs', body.songName);
                    if (fs.existsSync(htdemucsDir)) {
                        fs.writeFileSync(path.join(htdemucsDir, 'lyrics.lrc'), body.lrcText);
                    }
                    console.log(`[SONIX API] Saved edited lyrics for: ${body.songName}`);
                }
                res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({ status: 'success' }));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({ status: 'error', message: 'Invalid payload' }));
            }
        });
        return;
    }

    // Static Files serving with standard URL Decoding
    let decodedUrl = req.url;
    try {
        decodedUrl = decodeURIComponent(req.url);
    } catch (e) {
        console.error("[SONIX SERVER] Failed to decode URL component:", e);
    }

    let filePath;
    if (decodedUrl.startsWith('/stems/')) {
        filePath = path.join(STEMS_DIR, decodedUrl.substring(7));
    } else {
        filePath = path.join(DIRECTORY, decodedUrl === '/' ? 'index.html' : decodedUrl);
        if (!fs.existsSync(filePath)) {
            filePath = path.join(DIRECTORY, 'dist/vocal-remover-angular/browser', decodedUrl === '/' ? 'index.html' : decodedUrl);
        }
        
        // Fallback if index is requested or standard assets
        if (!fs.existsSync(filePath)) {
            filePath = path.join(DIRECTORY, 'src', decodedUrl === '/' ? 'index.html' : decodedUrl);
        }
    }

    const ext = path.extname(filePath);
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    
    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('File Not Found');
        } else {
            res.writeHead(200, { 
                'Content-Type': contentType,
                'Access-Control-Allow-Origin': '*'
            });
            res.end(content);
        }
    });
});

server.listen(PORT, () => {
    console.log("=================================================");
    console.log("   SONIX // PREMIUM LOCAL AUDIO NODE SERVER      ");
    console.log("=================================================");
    console.log(`Serving API & stems at: http://localhost:${PORT}`);
    console.log(`Local stems directory:  ${STEMS_DIR}`);
    console.log("=================================================");
    console.log("Press Ctrl+C to stop the server.");
});