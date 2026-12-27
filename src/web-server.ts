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

	constructor(
		private readonly logger: Logger,
		private readonly uuid: string,
		private readonly structure: DlnaStructure,
		private readonly sessionManager: SessionManager,
		private readonly configManager: DlnaConfigManager,
	) {}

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

		app.get(`/stream/:pluginId/:libraryId/:trackId`, async (req, res) => {
			const clientId = req.ip || req.socket.remoteAddress;
			if (!clientId) {
				res.status(400).send("Unknown remote address or client IP");
				return;
			}

			// Control points (e.g. the PS3) probe media URLs with HEAD before
			// playback. Answer immediately without creating a session or
			// spawning a transcode.
			if (req.method == "HEAD") {
				res.status(200).set({
					"Content-Type": "audio/mpeg",
					"Cache-Control": "no-store",
					"Accept-Ranges": "none",
				});
				res.end();
				return;
			}

			const session = await this.sessionManager.getOrCreateSession(
				clientId,
				req.params.pluginId,
				req.params.libraryId,
				req.params.trackId,
			);

			const producer = session.getAudioProducer();
			if (producer.type != "stream") {
				res.status(503).send("Unsupported audio producer");
				return;
			}
			const source = await producer.getStream();

			const ffmpeg = spawn("ffmpeg", [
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
			]);

			res.status(200).set({
				"Content-Type": "audio/mpeg",
				"Cache-Control": "no-store",
				"Accept-Ranges": "none",
			});

			source.pipe(ffmpeg.stdin);
			ffmpeg.stdout.pipe(res);

			// const metadata = await producer.getMetadata();
			// const range = req.headers.range;

			// if (!range) {
			// 	const stream = await producer.getStream();
			// 	res.set({
			// 		"Content-Type": metadata.mimeType,
			// 		"Content-Length": metadata.size,
			// 		"Accept-Ranges": "bytes",
			// 	});
			// 	stream.pipe(res);
			// 	return;
			// }

			// const parts = range.replace(/bytes=/, "").split("-");
			// const start = parseInt(parts[0]!, 10);
			// const end = parts[1] ? parseInt(parts[1], 10) : metadata.size - 1;

			// if (start >= metadata.size || end >= metadata.size) {
			// 	res.status(416);
			// 	res.set("Content-Range", `bytes */${metadata.size}`);
			// 	res.send();
			// 	return;
			// }

			// const stream = await producer.getPart(start, end);
			// const chunkSize = end - start + 1;

			// res.status(206);
			// res.set({
			// 	"Content-Range": `bytes ${start}-${end}/${metadata.size}`,
			// 	"Accept-Ranges": "bytes",
			// 	"Content-Length": chunkSize,
			// 	"Content-Type": metadata.mimeType,
			// });

			// if (Buffer.isBuffer(stream)) {
			// 	res.send(stream);
			// } else {
			// 	stream.pipe(res);
			// }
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
