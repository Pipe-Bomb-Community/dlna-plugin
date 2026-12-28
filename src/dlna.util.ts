import { formatDuration } from "./util.js";
import { LPCM_CONTENT_FEATURES, LPCM_MIME } from "./lpcm.js";

export interface DlnaContainer {
	type: "container";
	id: string;
	parentId: string;
	title: string;
	upnpClass?: string;
	childCount?: number;
	albumArtUrl?: string;
}

export interface DlnaItem {
	type: "item";
	id: string;
	parentId: string;
	title: string;
	artist?: string;
	album?: string;
	albumArtUrl?: string;
	mimeType?: string;
	url: string;
	size?: number;
	duration?: number;
}

export type DlnaEntry = DlnaContainer | DlnaItem;

export const CONTENT_DIRECTORY_SERVICE_TYPE =
	"urn:schemas-upnp-org:service:ContentDirectory:1";
export const CONNECTION_MANAGER_SERVICE_TYPE =
	"urn:schemas-upnp-org:service:ConnectionManager:1";

/**
 * Content changes would bump this; the plugin serves a read-only view so a
 * constant is sufficient for compliant control-point initialisation.
 */
export const SYSTEM_UPDATE_ID = Date.now() % 4294967296;

const escapeXml = (str: string): string => {
	const xmlEntities: Record<string, string> = {
		"<": "&lt;",
		">": "&gt;",
		"&": "&amp;",
		"'": "&apos;",
		'"': "&quot;",
	};
	return str.replace(/[<>&'"]/g, (c) => xmlEntities[c] || c);
};

/**
 * Build a SOAP action response envelope. Argument values are inserted verbatim,
 * so callers must pre-escape any values containing XML-special characters (the
 * DIDL Result in Browse is already escaped; capability/protocolInfo strings
 * contain none).
 */
export function buildSoapResponse(
	serviceType: string,
	actionName: string,
	args: Record<string, string | number>,
): string {
	const body = Object.entries(args)
		.map(([key, value]) => `            <${key}>${value}</${key}>`)
		.join("\n");
	return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
    <s:Body>
        <u:${actionName}Response xmlns:u="${serviceType}">
${body}
        </u:${actionName}Response>
    </s:Body>
</s:Envelope>`;
}

/**
 * Build a SOAP fault carrying a UPnP error. Returned (with HTTP 500) for
 * unrecognised actions instead of a mismatched action response, which strict
 * control points reject.
 */
export function buildSoapFault(
	errorCode: number,
	errorDescription: string,
): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
    <s:Body>
        <s:Fault>
            <faultcode>s:Client</faultcode>
            <faultstring>UPnPError</faultstring>
            <detail>
                <UPnPError xmlns="urn:schemas-upnp-org:control-1-0">
                    <errorCode>${errorCode}</errorCode>
                    <errorDescription>${escapeXml(errorDescription)}</errorDescription>
                </UPnPError>
            </detail>
        </s:Fault>
    </s:Body>
</s:Envelope>`;
}

export function buildDlnaBrowseResponse(
	entries: DlnaEntry[],
	totalMatches?: number | null,
): string {
	const didlItems = entries.map((entry) => {
		const info: Record<string, string> = {
			"dc:title": escapeXml(entry.title),
		};
		const albumArtElement = entry.albumArtUrl
			? `\n\t<upnp:albumArtURI dlna:profileID="JPEG_TN">${escapeXml(entry.albumArtUrl)}</upnp:albumArtURI>`
			: "";

		if (entry.type === "container") {
			const upnpClass = entry.upnpClass || "object.container.storageFolder";
			info["upnp:class"] = upnpClass;

			return `
    <container id="${entry.id}" parentID="${entry.parentId}" restricted="1" searchable="0" childCount="${entry.childCount ?? 1}">
		${Object.entries(info)
			.map(([key, value]) => `<${key}>${value}</${key}>`)
			.join("\n\t")}${albumArtElement}
    </container>`.trim();
		} else {
			const mimeType = entry.mimeType || "audio/mpeg";

			let protoInfo = `http-get:*:${mimeType}:*`;
			if (mimeType === "audio/mpeg") {
				protoInfo =
					"http-get:*:audio/mpeg:DLNA.ORG_PN=MP3;DLNA.ORG_OP=01;DLNA.ORG_FLAGS=01700000000000000000000000000000";
			} else if (mimeType === LPCM_MIME) {
				protoInfo = `http-get:*:${LPCM_MIME}:${LPCM_CONTENT_FEATURES}`;
			} else if (mimeType === "audio/x-flac" || mimeType === "audio/flac") {
				protoInfo =
					"http-get:*:audio/x-flac:DLNA.ORG_OP=01;DLNA.ORG_FLAGS=01700000000000000000000000000000";
			}

			const sizeAttr = entry.size ? ` size="${entry.size}"` : "";
			const durationAttr =
				typeof entry.duration == "number"
					? ` duration="${formatDuration(entry.duration)}"`
					: "";

			const resElement = `<res protocolInfo="${protoInfo}"${sizeAttr}${durationAttr}>${entry.url}</res>`;

			info["upnp:class"] = "object.item.audioItem.musicTrack";

			if (entry.artist) {
				info["upnp:artist"] = escapeXml(entry.artist);
				info["dc:creator"] = escapeXml(entry.artist);
			}
			if (entry.album) {
				info["upnp:album"] = escapeXml(entry.album);
			}

			return `<item id="${entry.id}" parentID="${entry.parentId}" restricted="1">
	${Object.entries(info)
		.map(([key, value]) => `<${key}>${value}</${key}>`)
		.join("\n\t")}${albumArtElement}
	${resElement}
</item>`.trim();
		}
	});

	const didlRaw = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" 
           xmlns:dc="http://purl.org/dc/elements/1.1/" 
           xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" 
           xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">
    ${didlItems.join("\n    ")}
</DIDL-Lite>`;

	const escapedDidl = escapeXml(didlRaw.trim());

	const matchCount = totalMatches ?? entries.length;
	return buildSoapResponse(CONTENT_DIRECTORY_SERVICE_TYPE, "Browse", {
		Result: escapedDidl,
		NumberReturned: entries.length,
		TotalMatches: matchCount,
		UpdateID: SYSTEM_UPDATE_ID,
	});
}
