//
// protocol.js — the existing universal capability protocol over WebSocket.
//
// WebSocket is another transport for the same logical protocol. Each WebSocket
// data message carries exactly the bytes of the native protocol frame stream:
//
//   bytes 0..3   payload-region length, network byte order
//   byte  4      protocol version (1)
//   byte  5      encoding identifier (1 = UTF-8 JSON)
//   bytes 6..    encoded message payload
//
// The browser reassembles the byte stream incrementally across message
// boundaries, exactly as the engine does across arbitrary TCP reads, so framing,
// correlation, streams and capability discovery are the unchanged logical
// contracts every other client uses. No browser-specific tool catalog, session
// management, agentic loop or inference abstraction exists here.
//

const PROTOCOL_VERSION = 1;
const PROTOCOL_ENCODING_JSON = 1;
const MAXIMUM_FRAME_BYTES = 4 * 1024 * 1024;
const RECONNECT_DELAY_MS = 1500;

// One incremental frame decoder over the received byte stream. Memory is
// bounded: a declared length beyond the bound is reported, never allocated from.
class FrameStreamDecoder
{
    constructor()
    {
        this.buffer = new Uint8Array(0);
        this.lost = false;
    }

    feed(bytes)
    {
        const incoming = new Uint8Array(bytes);
        const merged = new Uint8Array(this.buffer.length + incoming.length);
        merged.set(this.buffer, 0);
        merged.set(incoming, this.buffer.length);
        this.buffer = merged;
    }

    // Decode every complete frame currently buffered. Throws on framing loss.
    takeFrames()
    {
        const frames = [];

        for (;;)
        {
            if (this.buffer.length < 6)
                break;

            const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
            const length = view.getUint32(0);

            if (length > MAXIMUM_FRAME_BYTES)
            {
                this.lost = true;
                throw new Error("frame length exceeds the protocol bound: " + length);
            }

            const version = this.buffer[4];
            const encoding = this.buffer[5];

            if (version !== PROTOCOL_VERSION)
            {
                this.lost = true;
                throw new Error("unsupported protocol version: " + version);
            }

            if (encoding !== PROTOCOL_ENCODING_JSON)
            {
                this.lost = true;
                throw new Error("unsupported message encoding: " + encoding);
            }

            // The whole frame is the 4-byte length field plus the region it
            // counts: version byte, encoding byte and payload. The payload sits
            // at offset 6 and spans length - 2 bytes.
            if (this.buffer.length < 4 + length)
                break;

            frames.push(this.buffer.slice(6, 4 + length));
            this.buffer = this.buffer.slice(4 + length);
        }

        return frames;
    }
}

// Encode one logical message as one complete native frame.
function frameMessage(payloadText)
{
    const payload = new TextEncoder().encode(payloadText);
    const regionLength = 2 + payload.length;

    const frame = new Uint8Array(6 + payload.length);
    const view = new DataView(frame.buffer);

    view.setUint32(0, regionLength);
    frame[4] = PROTOCOL_VERSION;
    frame[5] = PROTOCOL_ENCODING_JSON;
    frame.set(payload, 6);

    return frame;
}

//
// The browser's protocol connection.
//
// It announces itself, dispatches inbound messages by kind, correlates invoke
// responses, and exposes streams. Reconnection reconstructs nothing by itself:
// the owner re-reads authoritative engine state after every (re)connection.
//
export class ProtocolClient
{
    constructor(participant = "moriarty-browser")
    {
        this.participant = participant;
        this.socket = null;
        this.decoder = new FrameStreamDecoder();
        this.connected = false;
        this.sequence = 0;
        this.pending = new Map();
        this.messageListeners = [];
        this.streamListeners = [];
        this.statusListeners = [];
    }

    onStatus(listener)
    {
        this.statusListeners.push(listener);
    }

    onMessage(kind, listener)
    {
        this.messageListeners.push({ kind, listener });
    }

    onStream(listener)
    {
        this.streamListeners.push(listener);
    }

    emitStatus(status, detail)
    {
        for (const listener of this.statusListeners)
            listener(status, detail);
    }

    connect()
    {
        const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
        const url = scheme + "//" + window.location.host + "/protocol";

        this.emitStatus("connecting");

        const socket = new WebSocket(url);
        socket.binaryType = "arraybuffer";
        this.socket = socket;

        // Events from a socket that has been superseded are ignored, so a stale
        // attempt can never flip the status of the current connection or pile up
        // overlapping reconnects. This keeps disconnection and reconnection during
        // an active mission orderly.
        socket.addEventListener("open", () =>
        {
            if (this.socket !== socket)
            {
                socket.close();
                return;
            }

            this.connected = true;
            this.decoder = new FrameStreamDecoder();

            this.send({ kind: "hello", participant: this.participant });

            this.emitStatus("connected");
        });

        socket.addEventListener("message", (event) =>
        {
            if (this.socket !== socket)
                return;

            let frames;

            try
            {
                this.decoder.feed(event.data);
                frames = this.decoder.takeFrames();
            }
            catch (error)
            {
                // Framing integrity is lost: the stream can no longer be honoured,
                // so the connection settles rather than continuing on arbitrary bytes.
                this.emitStatus("framing-lost", error.message);
                socket.close();
                return;
            }

            for (const frame of frames)
            {
                try
                {
                    this.handlePayload(frame);
                }
                catch (error)
                {
                    // A consumer fault is reported, never allowed to tear down a
                    // healthy connection.
                    this.emitStatus("message-error", error.message);
                }
            }
        });

        socket.addEventListener("close", (event) =>
        {
            if (this.socket !== socket)
                return;

            this.connected = false;
            this.rejectAllPending("the connection closed");
            this.emitStatus("disconnected");

            window.setTimeout(() => this.connect(), RECONNECT_DELAY_MS);
        });

        socket.addEventListener("error", () =>
        {
            if (this.socket !== socket)
                return;

            this.emitStatus("error");
        });
    }

    send(message)
    {
        if (!this.connected || this.socket === null)
            throw new Error("the protocol connection is not established");

        this.socket.send(frameMessage(JSON.stringify(message)));
    }

    nextId()
    {
        this.sequence += 1;
        return this.participant + "-" + this.sequence;
    }

    // Invoke one registered capability through the existing logical contract and
    // settle its correlated response.
    invoke(operation, callArguments = {})
    {
        const id = this.nextId();

        return new Promise((resolve, reject) =>
        {
            this.pending.set(id, { resolve, reject, operation });

            try
            {
                this.send({ kind: "invoke", id, operation, content: callArguments });
            }
            catch (error)
            {
                this.pending.delete(id);
                reject(error);
            }
        });
    }
    // Discover the catalog of capabilities the engine provides, through the
    // existing logical contract: a Discover request settled by its Catalog.
    discover()
    {
        const id = this.nextId();

        return new Promise((resolve, reject) =>
        {
            this.pending.set(id, { resolve, reject, operation: "discover" });

            try
            {
                this.send({ kind: "discover", id });
            }
            catch (error)
            {
                this.pending.delete(id);
                reject(error);
            }
        });
    }


    rejectAllPending(reason)
    {
        for (const entry of this.pending.values())
            entry.reject(new Error(reason));

        this.pending.clear();
    }

    handlePayload(frame)
    {
        let message;

        try
        {
            message = JSON.parse(new TextDecoder().decode(frame));
        }
        catch (error)
        {
            this.emitStatus("malformed-message", error.message);
            return;
        }

        const kind = message.kind;

        // Correlated terminal responses settle outstanding invocations.
        if (kind === "result" && typeof message.id === "string")
        {
            const entry = this.pending.get(message.id);

            if (entry !== undefined)
            {
                this.pending.delete(message.id);

                if (message.ok === true)
                    entry.resolve(message);
                else
                {
                    const error = message.error || {};
                    entry.reject(new Error(error.message || ("the invocation failed: " + (error.code || "unknown"))));
                }
            }

            return;
        }

        // The catalog responding to a Discover request settles it.
        if (kind === "catalog" && typeof message.id === "string")
        {
            const entry = this.pending.get(message.id);

            if (entry !== undefined)
            {
                this.pending.delete(message.id);

                if (message.ok === true)
                    entry.resolve(message);
                else
                {
                    const error = message.error || {};
                    entry.reject(new Error(error.message || "discovery failed"));
                }
            }

            return;
        }

        if (kind === "stream")
        if (kind === "stream")
        {
            for (const listener of this.streamListeners)
                listener(message);
        }

        for (const entry of this.messageListeners)
        {
            if (entry.kind === kind || entry.kind === "*")
                entry.listener(message);
        }
    }
}