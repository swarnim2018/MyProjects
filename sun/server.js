const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT || 3000);
const PAYPAL_ENV = process.env.PAYPAL_ENV || "sandbox";
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID || "";
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET || "";
const PAYPAL_API = PAYPAL_ENV === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
const SESSION_COOKIE = "sun_session";
const db = new DatabaseSync(path.join(__dirname, "sun-payments.sqlite"));

if (PAYPAL_ENV !== "sandbox" && PAYPAL_ENV !== "live") {
    throw new Error("PAYPAL_ENV must be either 'sandbox' or 'live'.");
}

db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        clicks INTEGER NOT NULL DEFAULT 1000,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        status TEXT NOT NULL DEFAULT 'CREATED',
        capture_id TEXT UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
`);

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function sendJson(response, status, data) {
    response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
    });
    response.end(JSON.stringify(data));
}

function ensureSession(request, response) {
    const cookieHeader = request.headers.cookie || "";
    const cookie = cookieHeader.split(";").map((part) => part.trim())
        .find((part) => part.startsWith(SESSION_COOKIE + "="));
    let sessionId = cookie && cookie.slice(SESSION_COOKIE.length + 1);

    if (!sessionId || !/^[a-f0-9]{64}$/.test(sessionId)) {
        sessionId = crypto.randomBytes(32).toString("hex");
        const secure = PAYPAL_ENV === "live" ? "; Secure" : "";
        response.setHeader(
            "Set-Cookie",
            SESSION_COOKIE + "=" + sessionId + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000" + secure
        );
        db.prepare("INSERT INTO sessions (id) VALUES (?)").run(sessionId);
    } else {
        const session = db.prepare("SELECT id FROM sessions WHERE id = ?").get(sessionId);
        if (!session) {
            db.prepare("INSERT INTO sessions (id) VALUES (?)").run(sessionId);
        }
    }

    return sessionId;
}

function getClicks(sessionId) {
    const session = db.prepare("SELECT clicks FROM sessions WHERE id = ?").get(sessionId);
    if (!session) {
        throw new HttpError(500, "Your session could not be loaded.");
    }
    return session.clicks;
}

async function paypalRequest(endpoint, options = {}) {
    if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
        throw new HttpError(503, "PayPal is not configured on the server.");
    }

    const credentials = Buffer.from(PAYPAL_CLIENT_ID + ":" + PAYPAL_CLIENT_SECRET).toString("base64");
    const tokenResponse = await fetch(PAYPAL_API + "/v1/oauth2/token", {
        method: "POST",
        headers: {
            "Authorization": "Basic " + credentials,
            "Content-Type": "application/x-www-form-urlencoded"
        },
        body: "grant_type=client_credentials"
    });
    if (!tokenResponse.ok) {
        throw new HttpError(502, "PayPal authentication failed. Check the server credentials.");
    }

    const token = await tokenResponse.json();
    const apiResponse = await fetch(PAYPAL_API + endpoint, {
        method: options.method || "GET",
        headers: {
            "Authorization": "Bearer " + token.access_token,
            "Content-Type": "application/json"
        },
        body: options.body ? JSON.stringify(options.body) : undefined
    });
    const result = await apiResponse.json();
    if (!apiResponse.ok) {
        throw new Error("PayPal API request failed with status " + apiResponse.status);
    }
    return result;
}

function verifiedCapture(order, expectedOrderId) {
    if (!order || order.id !== expectedOrderId || order.status !== "COMPLETED") return null;
    const units = order.purchase_units || [];
    if (units.length !== 1 || !units[0].amount ||
        units[0].amount.currency_code !== "USD" || units[0].amount.value !== "2.00") return null;
    const captures = units[0].payments && units[0].payments.captures;
    const capture = captures && captures[0];
    if (!capture || capture.status !== "COMPLETED" || !capture.id || !capture.amount ||
        capture.amount.currency_code !== "USD" || capture.amount.value !== "2.00" ||
        captures.length !== 1) return null;
    return capture;
}

function grantClicks(sessionId, orderId, captureId) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const order = db.prepare("SELECT status FROM orders WHERE id = ? AND session_id = ?")
            .get(orderId, sessionId);
        if (!order) throw new HttpError(404, "This PayPal order was not found for your session.");
        if (order.status === "CAPTURED") {
            const clicks = getClicks(sessionId);
            db.exec("COMMIT");
            return { clicks, alreadyCaptured: true };
        }
        if (order.status !== "CAPTURING") {
            throw new HttpError(409, "This order is not ready to be completed.");
        }
        const update = db.prepare(
            "UPDATE sessions SET clicks = clicks - 100 WHERE id = ? AND clicks >= 100"
        ).run(sessionId);
        if (update.changes !== 1) {
            throw new HttpError(409, "There are not enough clicks to complete this payment.");
        }
        db.prepare("UPDATE orders SET status = 'CAPTURED', capture_id = ? WHERE id = ?")
            .run(captureId, orderId);
        const clicks = getClicks(sessionId);
        db.exec("COMMIT");
        return { clicks, alreadyCaptured: false };
    } catch (error) {
        try { db.exec("ROLLBACK"); } catch (rollbackError) {
            console.error("Could not roll back payment transaction:", rollbackError.message);
        }
        throw error;
    }
}

function resetOrder(orderId) {
    db.prepare("UPDATE orders SET status = 'CREATED' WHERE id = ? AND status = 'CAPTURING'")
        .run(orderId);
}

async function handleCapture(sessionId, orderId) {
    const localOrder = db.prepare("SELECT status FROM orders WHERE id = ? AND session_id = ?")
        .get(orderId, sessionId);
    if (!localOrder) throw new HttpError(404, "This PayPal order was not found for your session.");
    if (localOrder.status === "CAPTURED") {
        return { clicks: getClicks(sessionId), alreadyCaptured: true };
    }
    if (localOrder.status === "CAPTURING") {
        const existing = await paypalRequest("/v2/checkout/orders/" + encodeURIComponent(orderId));
        const capture = verifiedCapture(existing, orderId);
        if (capture) return grantClicks(sessionId, orderId, capture.id);
        resetOrder(orderId);
    }
    if (getClicks(sessionId) < 100) {
        throw new HttpError(409, "At least 100 clicks are needed to pay to remove 100.");
    }
    const claim = db.prepare(
        "UPDATE orders SET status = 'CAPTURING' WHERE id = ? AND session_id = ? AND status = 'CREATED'"
    ).run(orderId, sessionId);
    if (claim.changes !== 1) {
        throw new HttpError(409, "This order is already being completed. Please try again shortly.");
    }
    let paypalOrder;
    try {
        paypalOrder = await paypalRequest(
            "/v2/checkout/orders/" + encodeURIComponent(orderId) + "/capture",
            { method: "POST", body: {} }
        );
    } catch (error) {
        resetOrder(orderId);
        throw new HttpError(502, "PayPal could not complete this payment.");
    }
    const capture = verifiedCapture(paypalOrder, orderId);
    if (!capture) {
        resetOrder(orderId);
        throw new HttpError(502, "PayPal did not confirm the expected $2.00 USD payment.");
    }
    return grantClicks(sessionId, orderId, capture.id);
}

async function handleRequest(request, response) {
    const url = new URL(request.url, "http://localhost");
    const sessionId = ensureSession(request, response);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.h/index.html")) {
        response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "strict-origin-when-cross-origin"
        });
        fs.createReadStream(path.join(__dirname, "index.h", "index.html")).pipe(response);
        return;
    }
    if (request.method === "GET" && url.pathname === "/api/config") {
        sendJson(response, 200, {
            ready: Boolean(PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET),
            clientId: PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET ? PAYPAL_CLIENT_ID : null
        });
        return;
    }
    if (request.method === "GET" && url.pathname === "/api/state") {
        sendJson(response, 200, { clicks: getClicks(sessionId) });
        return;
    }
    if (request.method === "POST" && url.pathname === "/api/click") {
        db.prepare("UPDATE sessions SET clicks = clicks - 1 WHERE id = ? AND clicks > 0")
            .run(sessionId);
        sendJson(response, 200, { clicks: getClicks(sessionId) });
        return;
    }
    if (request.method === "POST" && url.pathname === "/api/orders") {
        if (getClicks(sessionId) < 100) {
            throw new HttpError(409, "At least 100 clicks are needed to pay to remove 100.");
        }
        const order = await paypalRequest("/v2/checkout/orders", {
            method: "POST",
            body: {
                intent: "CAPTURE",
                purchase_units: [{
                    amount: { currency_code: "USD", value: "2.00" },
                    description: "Remove 100 SUN clicks"
                }]
            }
        });
        if (!order.id || order.status !== "CREATED") {
            throw new HttpError(502, "PayPal did not create the order.");
        }
        db.prepare("INSERT INTO orders (id, session_id) VALUES (?, ?)").run(order.id, sessionId);
        sendJson(response, 200, { id: order.id });
        return;
    }
    const captureMatch = request.method === "POST"
        ? url.pathname.match(/^\/api\/orders\/([A-Za-z0-9-]+)\/capture$/)
        : null;
    if (captureMatch) {
        sendJson(response, 200, await handleCapture(sessionId, captureMatch[1]));
        return;
    }
    sendJson(response, 404, { error: "Not found." });
}

const server = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
        if (response.headersSent) {
            response.destroy(error);
            return;
        }
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500) console.error("Request failed:", error);
        sendJson(response, status, {
            error: error instanceof HttpError ? error.message : "The server could not complete the request."
        });
    });
});

server.listen(PORT, () => {
    console.log("SUN click server running at http://localhost:" + PORT);
    console.log("PayPal environment: " + PAYPAL_ENV);
});
