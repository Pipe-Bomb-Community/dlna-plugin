import { Logger } from "@pipe-bomb/plugin-sdk";
import express from "express";
import { Server } from "http";
import {
	buildDlnaBrowseResponse,
	buildSoapFault,
	buildSoapResponse,
	CONNECTION_MANAGER_SERVICE_TYPE,
	CONTENT_DIRECTORY_SERVICE_TYPE,
	DlnaEntry,
	SYSTEM_UPDATE_ID,
} from "./dlna.util.js";
import { DlnaStructure } from "./dlna-structure.js";
import { SessionManager } from "./session-manager.js";
import { DlnaConfigManager } from "./dlna.config-manager.js";
import { escapeXml } from "./util.js";
import {
	CONNECTION_MANAGER_SCPD,
	CONTENT_DIRECTORY_SCPD,
	SOURCE_PROTOCOL_INFO,
} from "./scpd.js";
import path from "path";
import { randomUUID } from "crypto";
import { spawn } from "child_process";
import { Readable, Transform, TransformCallback } from "stream";
import sharp from "sharp";
import {
	LPCM_BYTES_PER_FRAME,
	LPCM_CONTENT_FEATURES,
	LPCM_MIME,
	LPCM_SAMPLE_RATE,
	getLpcmFrameCount,
} from "./lpcm.js";

const MP3_CONTENT_FEATURES =
	"DLNA.ORG_PN=MP3;DLNA.ORG_OP=01;DLNA.ORG_FLAGS=01700000000000000000000000000000";

class ExactByteCountStream extends Transform {
	private remaining: number;

	constructor(totalBytes: number) {
		super();
		this.remaining = totalBytes;
	}

	_transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		callback: TransformCallback,
	) {
		if (this.remaining <= 0) {
			callback();
			return;
		}

		if (chunk.length >= this.remaining) {
			this.push(chunk.subarray(0, this.remaining));
			this.remaining = 0;
		} else {
			this.remaining -= chunk.length;
			this.push(chunk);
		}
		callback();
	}

	_flush(callback: TransformCallback) {
		if (this.remaining > 0) {
			const zero = Buffer.alloc(64 * 1024);
			let left = this.remaining;
			while (left > 0) {
				const n = Math.min(left, zero.length);
				this.push(zero.subarray(0, n));
				left -= n;
			}
			this.remaining = 0;
		}
		callback();
	}
}

/**
 * Extract the invoked action name from a SOAPACTION header value such as
 * `"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"`.
 */
function parseSoapAction(header: string | string[] | undefined): string | null {
	if (typeof header != "string") {
		return null;
	}
	const match = header.replace(/"/g, "").match(/#(.+)$/);
	if (!match) {
		return null;
	}
	return match[1]!.trim();
}

/**
 * Send a SOAP control response with the headers UPnP control points expect.
 */
function sendSoap(res: express.Response, xml: string, status = 200) {
	res.set({
		"Content-Type": 'text/xml; charset="utf-8"',
		Connection: "close",
		EXT: "",
	});
	res.status(status).send(xml);
}

export class WebServer {
	private server: Server | null = null;
	private port: number | null = null;
	private ip: string | null = null;
	private readonly artworkCache = new Map<string, Buffer>();

	constructor(
		private readonly logger: Logger,
		private readonly uuid: string,
		private readonly structure: DlnaStructure,
		private readonly sessionManager: SessionManager,
		private readonly configManager: DlnaConfigManager,
	) {}

	private setMp3Headers(res: express.Response) {
		res.set({
			"Content-Type": "audio/mpeg",
			"Accept-Ranges": "none",
			"Cache-Control": "no-store",
			"contentFeatures.dlna.org": MP3_CONTENT_FEATURES,
			"transferMode.dlna.org": "Streaming",
		});
	}

	private setLpcmHeaders(res: express.Response, contentLength: number) {
		res.set({
			"Content-Type": LPCM_MIME,
			"Accept-Ranges": "bytes",
			"Cache-Control": "no-store",
			"Content-Length": contentLength.toString(),
			"contentFeatures.dlna.org": LPCM_CONTENT_FEATURES,
			"transferMode.dlna.org": "Streaming",
		});
	}

	private failResponse(res: express.Response, e: unknown, message: string) {
		this.logger.error(message, e);
		if (!res.headersSent) {
			res.removeHeader("Content-Length");
			res.removeHeader("Content-Range");
			res.status(500).end();
		} else {
			res.destroy();
		}
	}

	private runFfmpeg(
		source: Readable,
		res: express.Response,
		args: string[],
	) {
		const ffmpeg = spawn("ffmpeg", args);
		let stderr = "";
		ffmpeg.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});

		const abort = () => {
			source.destroy();
			ffmpeg.kill("SIGKILL");
		};

		res.on("close", () => {
			if (!res.writableEnded) {
				abort();
			}
		});

		ffmpeg.on("error", (e) => {
			this.failResponse(res, e, "Failed to start ffmpeg:");
		});

		ffmpeg.on("close", (code) => {
			if (code && !res.writableEnded) {
				this.logger.error(`ffmpeg exited with code ${code}: ${stderr.trim()}`);
				res.destroy();
			}
		});

		source.on("error", (e) => {
			this.failResponse(res, e, "Source stream failed:");
			abort();
		});

		ffmpeg.stdin.on("error", (e: NodeJS.ErrnoException) => {
			if (e.code != "EPIPE") {
				source.destroy(e);
			}
		});

		source.pipe(ffmpeg.stdin);
		return ffmpeg;
	}

	private async getStreamProducer(
		clientId: string,
		pluginId: string,
		libraryId: string,
		trackId: string,
	) {
		const session = await this.sessionManager.getOrCreateSession(
			clientId,
			pluginId,
			libraryId,
			trackId,
		);
		return session.getAudioProducer();
	}

	private async streamLpcm(
		req: express.Request,
		res: express.Response,
		clientId: string,
		pluginId: string,
		libraryId: string,
		trackId: string,
		totalFrames: number,
	) {
		const totalBytes = totalFrames * LPCM_BYTES_PER_FRAME;

		if (req.method == "HEAD") {
			this.setLpcmHeaders(res, totalBytes);
			res.status(200).end();
			return;
		}

		let startSample = 0;
		let endSample = totalFrames;
		let status = 200;
		let contentRange: string | null = null;

		const range = req.headers.range;
		if (range) {
			const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
			if (!match || (match[1] === "" && match[2] === "")) {
				res.status(416).set("Content-Range", `bytes */${totalBytes}`).end();
				return;
			}

			let reqStart: number;
			let reqEnd: number;
			if (match[1] === "") {
				const suffixLength = parseInt(match[2]!, 10);
				if (Number.isNaN(suffixLength) || suffixLength <= 0) {
					res.status(416).set("Content-Range", `bytes */${totalBytes}`).end();
					return;
				}
				reqStart = Math.max(0, totalBytes - suffixLength);
				reqEnd = totalBytes - 1;
			} else {
				reqStart = parseInt(match[1]!, 10);
				reqEnd = match[2] === "" ? totalBytes - 1 : parseInt(match[2]!, 10);
			}

			if (
				Number.isNaN(reqStart) ||
				Number.isNaN(reqEnd) ||
				reqStart > reqEnd ||
				reqStart >= totalBytes
			) {
				res.status(416).set("Content-Range", `bytes */${totalBytes}`).end();
				return;
			}

			reqEnd = Math.min(reqEnd, totalBytes - 1);
			startSample = Math.floor(reqStart / LPCM_BYTES_PER_FRAME);
			endSample = Math.min(
				totalFrames,
				Math.floor(reqEnd / LPCM_BYTES_PER_FRAME) + 1,
			);
			if (endSample <= startSample) {
				res.status(416).set("Content-Range", `bytes */${totalBytes}`).end();
				return;
			}

			const alignedStart = startSample * LPCM_BYTES_PER_FRAME;
			const alignedEnd = endSample * LPCM_BYTES_PER_FRAME - 1;
			status = 206;
			contentRange = `bytes ${alignedStart}-${alignedEnd}/${totalBytes}`;
		}

		const contentLength = (endSample - startSample) * LPCM_BYTES_PER_FRAME;

		const producer = await this.getStreamProducer(
			clientId,
			pluginId,
			libraryId,
			trackId,
		);
		if (producer.type != "stream") {
			res.status(503).send("Unsupported audio producer");
			return;
		}

		const source = await producer.getStream();
		const filter = `aresample=osr=${LPCM_SAMPLE_RATE}:ocl=stereo,atrim=start_sample=${startSample}:end_sample=${endSample}`;
		const args = [
			"-hide_banner",
			"-loglevel",
			"error",
			"-i",
			"pipe:0",
			"-vn",
			"-map",
			"0:a:0",
			"-af",
			filter,
			"-ar",
			String(LPCM_SAMPLE_RATE),
			"-ac",
			"2",
			"-c:a",
			"pcm_s16be",
			"-f",
			"s16be",
			"pipe:1",
		];

		this.setLpcmHeaders(res, contentLength);
		if (contentRange) {
			res.set("Content-Range", contentRange);
		}
		res.status(status);

		const ffmpeg = this.runFfmpeg(source, res, args);
		const exact = new ExactByteCountStream(contentLength);
		ffmpeg.stdout.pipe(exact).pipe(res);
	}

	private async streamMp3(
		req: express.Request,
		res: express.Response,
		clientId: string,
		pluginId: string,
		libraryId: string,
		trackId: string,
	) {
		if (req.method == "HEAD") {
			this.setMp3Headers(res);
			res.status(200).end();
			return;
		}

		const producer = await this.getStreamProducer(
			clientId,
			pluginId,
			libraryId,
			trackId,
		);
		if (producer.type != "stream") {
			res.status(503).send("Unsupported audio producer");
			return;
		}

		const source = await producer.getStream();
		const args = [
			"-hide_banner",
			"-loglevel",
			"error",
			"-i",
			"pipe:0",
			"-vn",
			"-map",
			"0:a:0",
			"-c:a",
			"libmp3lame",
			"-b:a",
			"192k",
			"-f",
			"mp3",
			"pipe:1",
		];

		this.setMp3Headers(res);
		res.status(200);

		const ffmpeg = this.runFfmpeg(source, res, args);
		ffmpeg.stdout.pipe(res);
	}

	async close() {
		const server = this.server;
		if (!server) {
			return;
		}
		return new Promise<void>((resolve) => {
			server.addListener("close", () => {
				this.server = null;
				resolve();
			});
			server.close();
		});
	}

	async listen(ip: string, port: number) {
		await this.close();

		this.ip = ip;
		this.port = port;

		const app = express();
		app.use((req, _res, next) => {
			this.logger.debug(
				`HTTP ${req.method} ${req.path} from ${req.ip || req.socket.remoteAddress}`,
			);
			next();
		});
		app.use(
			express.text({
				type: ["text/xml", "application/xml"],
			}),
		);

		app.get("/", (_req, res) => {
			res.send("Pipe Bomb DLNA server");
		});

		const assetsDir = path.join(import.meta.dirname, "..", "assets");
		this.logger.debug(`Exposing ${assetsDir}`);
		app.use("/assets", express.static(assetsDir));

		app.get("/dlna/description.xml", (_req, res) => {
			const xml = `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:dlna="urn:schemas-dlna-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>
    <friendlyName>${escapeXml(this.configManager.getName() || "Pipe Bomb")}</friendlyName>
    <manufacturer>Pipe Bomb</manufacturer>
    <manufacturerURL>https://pipebomb.net</manufacturerURL>
    <modelDescription>Pipe Bomb Server</modelDescription>
    <modelName>Pipe Bomb DLNA Plugin</modelName>
	<iconList>
		<icon>
			<mimetype>image/png</mimetype>
			<width>500</width>
			<height>500</height>
			<depth>24</depth>
			<url>/assets/pipe-bomb-logo.png</url>
		</icon>
	</iconList>
    <UDN>uuid:${this.uuid}</UDN>
    <dlna:X_DLNADOC xmlns:dlna="urn:schemas-dlna-org:device-1-0">DMS-1.50</dlna:X_DLNADOC>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>
        <controlURL>/dlna/control/ContentDirectory</controlURL>
        <eventSubURL>/dlna/event/ContentDirectory</eventSubURL>
        <SCPDURL>/dlna/scpd/ContentDirectory.xml</SCPDURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>
        <controlURL>/dlna/control/ConnectionManager</controlURL>
        <eventSubURL>/dlna/event/ConnectionManager</eventSubURL>
        <SCPDURL>/dlna/scpd/ConnectionManager.xml</SCPDURL>
      </service>
    </serviceList>
  </device>
</root>`;

			res.set("Content-Type", 'text/xml; charset="utf-8"');
			res.send(xml);
		});

		app.get("/dlna/scpd/ContentDirectory.xml", (_req, res) => {
			res.set("Content-Type", 'text/xml; charset="utf-8"');
			res.send(CONTENT_DIRECTORY_SCPD);
		});

		app.get("/dlna/scpd/ConnectionManager.xml", (_req, res) => {
			res.set("Content-Type", 'text/xml; charset="utf-8"');
			res.send(CONNECTION_MANAGER_SCPD);
		});

		app.post("/dlna/control/ContentDirectory", async (req, res) => {
			const body: string = req.body || "";
			const clientId = req.ip || req.socket.remoteAddress;
			if (!clientId) {
				res.status(400).send("Unknown remote address or client IP");
				return;
			}

			const action = parseSoapAction(req.headers.soapaction);

			if (action == "GetSortCapabilities") {
				sendSoap(
					res,
					buildSoapResponse(
						CONTENT_DIRECTORY_SERVICE_TYPE,
						"GetSortCapabilities",
						{ SortCaps: "" },
					),
				);
				return;
			}

			if (action == "GetSearchCapabilities") {
				sendSoap(
					res,
					buildSoapResponse(
						CONTENT_DIRECTORY_SERVICE_TYPE,
						"GetSearchCapabilities",
						{ SearchCaps: "" },
					),
				);
				return;
			}

			if (action == "GetSystemUpdateID") {
				sendSoap(
					res,
					buildSoapResponse(
						CONTENT_DIRECTORY_SERVICE_TYPE,
						"GetSystemUpdateID",
						{ Id: SYSTEM_UPDATE_ID },
					),
				);
				return;
			}

			// A missing SOAPACTION falls through to Browse for lenient clients;
			// any other recognised-but-unsupported action returns a fault.
			if (action != null && action != "Browse") {
				this.logger.debug(`Unsupported ContentDirectory action "${action}"`);
				sendSoap(res, buildSoapFault(401, "Invalid Action"), 500);
				return;
			}

			const objectIdMatch = body.match(/<ObjectID>(.*?)<\/ObjectID>/i);
			const browseFlagMatch = body.match(/<BrowseFlag>(.*?)<\/BrowseFlag>/i);

			const objectId = objectIdMatch ? objectIdMatch[1]! : "0";
			const browseFlag = browseFlagMatch
				? browseFlagMatch[1]
				: "BrowseDirectChildren";

			const entries: DlnaEntry[] = [];
			let totalMatches: number | undefined = undefined;

			try {
				if (browseFlag == "BrowseMetadata") {
					const entry = await this.structure.getMetadata(objectId, {
						serverIp: this.ip!,
						baseUrl: `http://${this.ip}:${this.port}`,
					});
					entries.push({
						...entry,
						id: objectId,
					});
				} else {
					const startingIndexMatch = body.match(
						/<StartingIndex>(.*?)<\/StartingIndex>/i,
					);
					const requestedCountMatch = body.match(
						/<RequestedCount>(.*?)<\/RequestedCount>/i,
					);

					const offset = parseInt(startingIndexMatch?.[1] ?? "", 10);
					const amount = parseInt(requestedCountMatch?.[1] ?? "", 10);

					const result = await this.structure.getContents(objectId, {
						offset: Number.isNaN(offset) ? 0 : offset,
						// RequestedCount 0 means "return all"; getContents caps the page.
						amount: Number.isNaN(amount) ? 0 : amount,
						serverIp: this.ip!,
						baseUrl: `http://${this.ip}:${this.port}`,
					});
					entries.push(
						...result.entries.map((entry) => ({
							...entry,
							parentId: objectId,
						})),
					);
					totalMatches = result.totalMatches;
				}
			} catch (e) {
				this.logger.error(e);
			}

			sendSoap(res, buildDlnaBrowseResponse(entries, totalMatches));
		});

		app.post("/dlna/control/ConnectionManager", (req, res) => {
			const action = parseSoapAction(req.headers.soapaction);

			if (action == "GetProtocolInfo") {
				sendSoap(
					res,
					buildSoapResponse(
						CONNECTION_MANAGER_SERVICE_TYPE,
						"GetProtocolInfo",
						{ Source: SOURCE_PROTOCOL_INFO, Sink: "" },
					),
				);
				return;
			}

			if (action == "GetCurrentConnectionIDs") {
				sendSoap(
					res,
					buildSoapResponse(
						CONNECTION_MANAGER_SERVICE_TYPE,
						"GetCurrentConnectionIDs",
						{ ConnectionIDs: "0" },
					),
				);
				return;
			}

			if (action == "GetCurrentConnectionInfo") {
				sendSoap(
					res,
					buildSoapResponse(
						CONNECTION_MANAGER_SERVICE_TYPE,
						"GetCurrentConnectionInfo",
						{
							RcsID: -1,
							AVTransportID: -1,
							ProtocolInfo: "",
							PeerConnectionManager: "",
							PeerConnectionID: -1,
							Direction: "Output",
							Status: "OK",
						},
					),
				);
				return;
			}

			this.logger.debug(`Unsupported ConnectionManager action "${action}"`);
			sendSoap(res, buildSoapFault(401, "Invalid Action"), 500);
		});

		// GENA eventing stub: acknowledge SUBSCRIBE/UNSUBSCRIBE so strict control
		// points complete initialisation. No events are actually published.
		app.use("/dlna/event/:service", (req, res, next) => {
			if (req.method == "SUBSCRIBE") {
				const existingSid = req.headers.sid;
				const sid =
					typeof existingSid == "string" ? existingSid : `uuid:${randomUUID()}`;

				const timeout = req.headers.timeout;
				res.set({
					SID: sid,
					TIMEOUT: typeof timeout == "string" ? timeout : "Second-1800",
					Connection: "close",
				});
				res.status(200).end();
				return;
			}

			if (req.method == "UNSUBSCRIBE") {
				res.status(200).end();
				return;
			}

			next();
		});

		app.get(`/art/:file`, async (req, res) => {
			const match = /^([0-9a-fA-F-]{36})\.([a-zA-Z0-9]+)$/.exec(req.params.file);
			if (!match) {
				res.status(404).end();
				return;
			}

			const uuid = match[1]!;
			const extension = match[2]!;
			const cacheKey = `${uuid}.${extension}`;

			try {
				let jpeg = this.artworkCache.get(cacheKey);
				if (!jpeg) {
					const raw = await this.structure.getArtwork(uuid, extension);
					if (!raw) {
						res.status(404).end();
						return;
					}

					try {
						jpeg = await sharp(raw)
							.resize(160, 160, { fit: "cover" })
							.jpeg({ quality: 80 })
							.toBuffer();
					} catch (e) {
						this.logger.error(`Failed to convert artwork ${cacheKey}:`, e);
						res.status(404).end();
						return;
					}

					if (this.artworkCache.size >= 300) {
						const oldest = this.artworkCache.keys().next().value;
						if (oldest) {
							this.artworkCache.delete(oldest);
						}
					}
					this.artworkCache.set(cacheKey, jpeg);
				}

				res.status(200).set({
					"Content-Type": "image/jpeg",
					"Content-Length": jpeg.length.toString(),
					"Cache-Control": "public, max-age=31536000, immutable",
					ETag: `"${uuid}-jpeg-tn"`,
				});
				res.end(jpeg);
			} catch (e) {
				this.logger.error(`Failed to serve artwork ${cacheKey}:`, e);
				if (!res.headersSent) {
					res.status(404).end();
				}
			}
		});

		app.get(`/stream/:pluginId/:libraryId/:trackId`, async (req, res) => {
			const clientId = req.ip || req.socket.remoteAddress;
			if (!clientId) {
				res.status(400).send("Unknown remote address or client IP");
				return;
			}

			const { pluginId, libraryId, trackId } = req.params;

			try {
				const duration = await this.structure.getTrackDuration(
					pluginId,
					libraryId,
					trackId,
				);
				const totalFrames =
					duration !== null ? getLpcmFrameCount(duration) : 0;

				if (totalFrames > 0) {
					await this.streamLpcm(
						req,
						res,
						clientId,
						pluginId,
						libraryId,
						trackId,
						totalFrames,
					);
				} else {
					await this.streamMp3(
						req,
						res,
						clientId,
						pluginId,
						libraryId,
						trackId,
					);
				}
			} catch (e) {
				this.failResponse(res, e, "Failed to stream track:");
			}
		});

		this.server = app.listen(port, (error) => {
			if (error) {
				this.logger.error("Failed to start DLNA web server:", error);
			} else {
				this.logger.debug(`DLNA HTTP server listening on http://${ip}:${port}`);
			}
		});
	}

	getAddress() {
		if (!this.ip || !this.port) {
			return null;
		}
		return {
			ip: this.ip,
			port: this.port,
		};
	}
}
