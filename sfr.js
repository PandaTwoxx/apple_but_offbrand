// This script requires the 'express' and 'ws' packages.
// Install them using: npm install express ws

const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const fsWatch = require('fs'); // Use non-promises version for watching
const https = require('https'); 
const ws = require('ws'); // New: Import WebSocket library

const app = express();
const PORT = 3000;
const STATIC_DIR = path.join(__dirname, 'static');

// --- Configuration ---
const ROOT_TARGET_DOMAIN = 'crazygames.com'; 
const DEFAULT_SUBDOMAIN = 'www';

// Define the subdomains to handle and their path prefix mapping (e.g., /_store_/ -> store.apple.com)
const SUBDOMAIN_MAP = {
    'www': 'www',
    'store': 'store',
    'support': 'support',
    'imgs': 'imgs',
    'developer': 'developer',
    'builds': 'builds',
    // Add more subdomains here if needed (e.g., 'developer': 'developer')
};
// ---------------------

// --- PRODUCTION CHECK ---
// Determine if we are running in development mode (watcher enabled)
const IS_DEV_MODE = !process.argv.includes('--production') && process.env.NODE_ENV !== 'production';

// WebSocket setup variables
let sockets = [];
let wss = null;

// --- Helper: Broadcast Reload Signal ---
function broadcastReload() {
    sockets.forEach(socket => {
        if (socket.readyState === ws.OPEN) {
            socket.send('reload');
        }
    });
    console.log('[WATCHER] Broadcasted reload signal.');
}

// --- Helper: Simple Request Logger (Required for the middleware) ---
const logRequest = (type, status, ip, server, url, message) => {
    // Basic log format for visibility
    console.log(`[${type}] ${status} ${ip} -> ${server} ${url} - ${message}`);
};

// --- Helper: Get Client IP (for logging) ---
const getClientIp = (req) => {
    return req.headers['x-forwarded-for']?.split(',').shift() ||
        req.socket?.remoteAddress ||
        'unknown';
};
const getServerAddr = (req) => req.hostname || 'localhost';

// --- File Watcher (Development Only) ---
if (IS_DEV_MODE) {
    fsWatch.watch(STATIC_DIR, { recursive: true }, (eventType, filename) => {
        console.log(`[WATCHER] File change detected (${eventType}): ${filename}`);
        // Debounce reload signal slightly to handle rapid save operations
        setTimeout(broadcastReload, 100);
    });
    console.log(`[WATCHER] Watching static folder: ${STATIC_DIR}`);
}

// --- Proxy Middleware ---
app.use(async (req, res, next) => {
    const clientIp = getClientIp(req);
    const serverAddr = getServerAddr(req);

    // 1. Local Static File Check
    const localPath = path.join(STATIC_DIR, req.url.split('?')[0]);
    let effectiveTargetDomain = '';
    let isProxied = true;
    const targetProtocol = https;
    let targetPort = 443;
    let targetDomain = DEFAULT_SUBDOMAIN; // Default for subdomain mapping

    try {
        const stat = await fs.stat(localPath);
        if (stat.isFile()) {
            res.sendFile(localPath);
            isProxied = false;
            logRequest('STATIC', 200, clientIp, serverAddr, req.originalUrl, localPath);
            return;
        }
    } catch (e) {
        // File not found, continue to proxy logic
    }

    // 2. Determine target domain based on path prefix (or default)
    const match = req.originalUrl.match(/^\/_(.+?)_\//);
    if (match) {
        targetDomain = match[1];
        if (!SUBDOMAIN_MAP[targetDomain]) {
            targetDomain = DEFAULT_SUBDOMAIN; // Fall back to default
        }
        // Strip the prefix for the proxy request
        req.url = req.originalUrl.replace(new RegExp(`^/_${match[1]}_/`), '/');
    }

    // Resolve the final target domain
    effectiveTargetDomain = `${SUBDOMAIN_MAP[targetDomain]}.${ROOT_TARGET_DOMAIN}`;


    // --- PROXY LOGIC ---
    if (isProxied) {
        let proxyReq; // Declared outside try/catch so it's available for client abort handler

        // CRITICAL FIX: Handle client abort/error before creating the proxy request.
        // If the client aborts (e.g., closes browser tab), we must destroy the proxy request
        // if it was created, to prevent EPIPE/write after end errors.
        const cleanupAndDestroy = (reason) => {
            if (proxyReq && !proxyReq.destroyed) {
                proxyReq.destroy();
            }
            if (!res.headersSent) {
                res.writeHead(504, { 'Content-Type': 'text/plain' });
                res.end(`Proxy Request Aborted by Client: ${reason}`);
            }
        };

        req.on('aborted', () => cleanupAndDestroy('Client Aborted'));
        req.on('close', () => cleanupAndDestroy('Client Connection Closed'));
        req.on('error', (err) => {
            console.error(`Client Request Stream Error: ${err.message}`);
            cleanupAndDestroy('Client Stream Error');
        });

        // CRITICAL HEADER ADJUSTMENTS for proxying:
        // 1. Remove 'connection' header, which often causes issues with keep-alive across proxies.
        delete req.headers['connection'];
        // 2. Ensure 'Host' header is set correctly for the target server.
        req.headers['host'] = effectiveTargetDomain;


        const proxyOptions = {
            host: effectiveTargetDomain,
            port: targetPort,
            path: req.url,
            method: req.method,
            headers: req.headers,
        };

        // Attempt to proxy the request
        try {
            proxyReq = targetProtocol.request(proxyOptions, (proxyRes) => {
                // Remove problematic headers from the response before sending them to the client
                delete proxyRes.headers['content-encoding'];
                delete proxyRes.headers['content-length'];
                delete proxyRes.headers['connection'];

                // Pipe the response back to the client
                res.writeHead(proxyRes.statusCode, proxyRes.headers);
                proxyRes.pipe(res, { end: true });
                logRequest('PROXY', proxyRes.statusCode, clientIp, serverAddr, req.originalUrl, effectiveTargetDomain);

                // Handle proxy response stream errors (good practice)
                proxyRes.on('error', (e) => {
                    console.error(`Proxy Response Stream Error: ${e.message}`);
                    if (!res.headersSent) {
                        res.writeHead(500, { 'Content-Type': 'text/plain' });
                    }
                    if (!res.writableEnded) {
                         res.end('Proxy Response Stream Error');
                    }
                });
            });

            // Handle errors on the new request to the target server
            proxyReq.on('error', (e) => {
                try {
                    console.error(`Proxy Error connecting to ${effectiveTargetDomain}: ${e.message}`);
                    if (!res.headersSent) {
                        res.writeHead(500, { 'Content-Type': 'text/plain' });
                        res.end(`Proxy Error connecting to ${effectiveTargetDomain}: ${e.message}`);
                    }
                    logRequest('PROXY', 500, clientIp, serverAddr, req.originalUrl, `(Error: ${e.message})`);
                } catch (err) {
                    console.error(`Double error during proxy error handling: ${err.message}`);
                }
            });

            // Pipe request body if applicable
            const methodsWithBody = ['POST', 'PUT', 'PATCH'];
            if (methodsWithBody.includes(req.method.toUpperCase())) {
                // CRITICAL FIX: Add error handling to the pipe operation
                req.pipe(proxyReq, { end: true }).on('error', (err) => {
                    // This catches errors during the piping process (e.g., EPIPE)
                    console.error(`Piping error from client to proxy target: ${err.message}`);
                    if (!proxyReq.destroyed) {
                        proxyReq.destroy();
                    }
                    if (!res.headersSent) {
                        res.writeHead(500, { 'Content-Type': 'text/plain' });
                        res.end('Piping Request Body Failed');
                    }
                });
            } else {
                proxyReq.end();
            }
        } catch (e) {
            console.error(`Proxy setup error for ${req.originalUrl}: ${e.message}`);
            logRequest('PROXY', 500, clientIp, serverAddr, req.originalUrl, `(Error: ${e.message})`);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end(`Proxy Error connecting to ${effectiveTargetDomain}: ${e.message}`);
            } else if (!res.writableEnded) {
                res.end();
            }
        }
    }
});


// Start the server
const server = app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
    console.log(`\n--- Proxy Routes ---`);
    console.log(`- Base (www): http://localhost:${PORT}/ (Proxies to www.${ROOT_TARGET_DOMAIN})`);
    console.log(`- Store: http://localhost:${PORT}/_store_/ (Proxies to store.${ROOT_TARGET_DOMAIN})`);
    console.log(`- Support: http://localhost:${PORT}/_support_/ (Proxies to support.${ROOT_TARGET_DOMAIN})`);
    console.log(`--------------------`);
    console.log(`\nTo test local content, make sure files exist in the 'static/' folder.`);

    // WebSocket Server Initialization (Conditional)
    if (IS_DEV_MODE) {
        wss = new ws.WebSocketServer({ server });
        wss.on('connection', (socket) => {
            sockets.push(socket);
            socket.on('close', () => {
                sockets = sockets.filter(s => s !== socket);
            });
            // New: Inject a tiny script on the first connect to enable hot-reloading
            socket.send(`
                (function() {
                    const ws = new WebSocket('ws://' + window.location.host);
                    ws.onmessage = (event) => {
                        if (event.data === 'reload') {
                            console.log('Hot-reload triggered by proxy watcher.');
                            window.location.reload();
                        }
                    };
                })();
            `);
        });
        console.log(`[WATCHER] WebSocket server started for hot-reloading.`);
    }
});
