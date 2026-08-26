import { Logger } from "@pipe-bomb/plugin-sdk";
import dgram from "dgram";
import { WebServer } from "./web-server.js";
import {
	CONNECTION_MANAGER_SERVICE_TYPE,
	CONTENT_DIRECTORY_SERVICE_TYPE,
} from "./dlna.util.js";

const SSDP_PORT = 1900;
const MULTICAST_ADDRESS = "239.255.255.250";
const DEVICE_TYPE = "urn:schemas-upnp-org:device:MediaServer:1";
// DLNA control points (e.g. Yamaha AVRs) classify a device as a DLNA Media
// Server by the DLNADOC token in this header of the SSDP discovery response,
// before ever fetching description.xml. UPnP/1.0 must match the device's
// advertised specVersion. Omitting DLNADOC makes strict clients treat us as a
// generic UPnP device and never add us to their server list.
const SERVER_HEADER = "Linux/6.1 UPnP/1.0 DLNADOC/1.50 PipeBombDLNA/1.0";
const MAX_AGE = 1800;

interface SsdpTarget {
	// The value echoed as ST (search) / NT (notify).
	type: string;
	usn: string;
}

export class DiscoveryServer {
	private socket: dgram.Socket | null = null;
	private advertiseTimer: NodeJS.Timeout | null = null;
	// UPnP 1.1 §1.2.2: BOOTID must increment on every restart so control points
	// discard their cached device state. A Unix timestamp (seconds) satisfies
	// the monotonic-increase requirement and fits within the 32-bit int the spec allows.
	private readonly bootId = Math.round(Date.now() / 1000);

	constructor(
		private readonly logger: Logger,
		private readonly webServer: WebServer,
		private readonly uuid: string,
	) {}

	/**
	 * The SSDP targets a root MediaServer must announce: the root device, the
	 * device UUID, the device type, and each hosted service.
	 */
	private getTargets(): SsdpTarget[] {
		const udn = `uuid:${this.uuid}`;
		return [
			{ type: "upnp:rootdevice", usn: `${udn}::upnp:rootdevice` },
			{ type: udn, usn: udn },
			{ type: DEVICE_TYPE, usn: `${udn}::${DEVICE_TYPE}` },
			{
				type: CONTENT_DIRECTORY_SERVICE_TYPE,
				usn: `${udn}::${CONTENT_DIRECTORY_SERVICE_TYPE}`,
			},
			{
				type: CONNECTION_MANAGER_SERVICE_TYPE,
				usn: `${udn}::${CONNECTION_MANAGER_SERVICE_TYPE}`,
			},
		];
	}

	private getLocation(): string | null {
		const address = this.webServer.getAddress();
		if (!address) {
			return null;
		}
		return `http://${address.ip}:${address.port}/dlna/description.xml`;
	}

	private parseHeaders(text: string): Record<string, string> {
		const headers: Record<string, string> = {};
		for (const line of text.split(/\r?\n/)) {
			const index = line.indexOf(":");
			if (index <= 0) {
				continue;
			}
			const key = line.slice(0, index).trim().toLowerCase();
			headers[key] = line.slice(index + 1).trim();
		}
		return headers;
	}

	private buildSearchResponse(
		st: string,
		usn: string,
		location: string,
	): Buffer {
		return Buffer.from(
			[
				"HTTP/1.1 200 OK",
				`CACHE-CONTROL: max-age=${MAX_AGE}`,
				"EXT:",
				`LOCATION: ${location}`,
				`SERVER: ${SERVER_HEADER}`,
				`ST: ${st}`,
				`USN: ${usn}`,
				`BOOTID.UPNP.ORG: ${this.bootId}`,
				"CONFIGID.UPNP.ORG: 1",
				"Content-Length: 0",
				"\r\n",
			].join("\r\n"),
		);
	}

	private buildNotify(
		nts: string,
		target: SsdpTarget,
		location: string,
	): Buffer {
		const lines = [
			"NOTIFY * HTTP/1.1",
			`HOST: ${MULTICAST_ADDRESS}:${SSDP_PORT}`,
			`NT: ${target.type}`,
			`NTS: ${nts}`,
			`USN: ${target.usn}`,
			`BOOTID.UPNP.ORG: ${this.bootId}`,
			"CONFIGID.UPNP.ORG: 1",
		];
		if (nts == "ssdp:alive") {
			lines.splice(2, 0, `CACHE-CONTROL: max-age=${MAX_AGE}`);
			lines.splice(3, 0, `LOCATION: ${location}`);
			lines.push(`SERVER: ${SERVER_HEADER}`);
		}
		lines.push("\r\n");
		return Buffer.from(lines.join("\r\n"));
	}

	/** Multicast an ssdp:alive announcement for every target. */
	private advertise() {
		const socket = this.socket;
		const location = this.getLocation();
		if (!socket || !location) {
			return;
		}
		for (const target of this.getTargets()) {
			const message = this.buildNotify("ssdp:alive", target, location);
			socket.send(message, 0, message.length, SSDP_PORT, MULTICAST_ADDRESS);
		}
	}

	listen() {
		this.socket?.close();

		const socket = dgram.createSocket({
			type: "udp4",
			reuseAddr: true,
		});
		this.socket = socket;

		socket.on("error", (e) => {
			this.logger.error(`Discovery Socket Error: ${e.message}`);
		});

		socket.on("listening", () => {
			try {
				socket.addMembership(MULTICAST_ADDRESS);
				socket.setMulticastTTL(4);
				this.logger.log(
					`Discovery server successfully joined multicast group ${MULTICAST_ADDRESS}`,
				);
			} catch (err: any) {
				this.logger.error(
					`Failed to join multicast group: ${err.message}. Ensure no firewall blocks UDP multicast.`,
				);
			}

			// Announce presence; retry shortly after in case the web server was
			// not yet listening, then refresh well within the cache lifetime.
			this.advertise();
			setTimeout(() => this.advertise(), 5000);
			this.advertiseTimer = setInterval(
				() => this.advertise(),
				(MAX_AGE / 2) * 1000,
			);
		});

		socket.on("message", (message, rinfo) => {
			const text = message.toString();
			if (!text.startsWith("M-SEARCH")) {
				return;
			}

			const headers = this.parseHeaders(text);
			const st = headers["st"];
			if (!st) {
				return;
			}

			const location = this.getLocation();
			if (!location) {
				return;
			}

			const matched = this.getTargets().filter(
				(target) => st == "ssdp:all" || st == target.type,
			);
			if (!matched.length) {
				return;
			}

			// Honour MX by jittering the reply within [0, MX] seconds (bounded).
			const mx = parseInt(headers["mx"] ?? "", 10);
			const boundedMx = Math.min(Number.isNaN(mx) ? 1 : Math.max(mx, 1), 5);
			const delay = Math.floor(Math.random() * boundedMx * 1000);

			setTimeout(() => {
				if (this.socket != socket) {
					return;
				}
				for (const target of matched) {
					const responseSt = st == "ssdp:all" ? target.type : st;
					const response = this.buildSearchResponse(
						responseSt,
						target.usn,
						location,
					);
					socket.send(response, 0, response.length, rinfo.port, rinfo.address);
				}
				this.logger.debug(
					`Responded to M-SEARCH (ST: ${st}) from ${rinfo.address}:${rinfo.port} with ${matched.length} target(s)`,
				);
			}, delay);
		});

		socket.bind(SSDP_PORT, () => {
			this.logger.debug(`Started discovery server`);
		});
	}

	/** Announce ssdp:byebye for every target and tear down the socket. */
	close() {
		if (this.advertiseTimer) {
			clearInterval(this.advertiseTimer);
			this.advertiseTimer = null;
		}

		const socket = this.socket;
		if (!socket) {
			return;
		}
		this.socket = null;

		for (const target of this.getTargets()) {
			const message = this.buildNotify("ssdp:byebye", target, "");
			try {
				socket.send(message, 0, message.length, SSDP_PORT, MULTICAST_ADDRESS);
			} catch (e) {
				this.logger.debug(`Failed to send ssdp:byebye: ${e}`);
			}
		}

		// Give the byebye datagrams a moment to flush before closing.
		setTimeout(() => socket.close(), 200);
	}
}
