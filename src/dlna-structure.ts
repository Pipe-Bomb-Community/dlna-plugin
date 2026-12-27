import {
	AttributeType,
	AuthClient,
	DataClient,
	ReadOnlyPlaylistClient,
	SavedAlbum,
	SavedAlbumArtist,
	SavedArtist,
	SavedArtistTrack,
	SavedAttribute,
	SavedAttributeValues,
	SavedPlaylist,
	SavedTrack,
	SearchSource,
} from "@pipe-bomb/plugin-sdk";
import { DlnaContainer, DlnaItem } from "./dlna.util.js";
import { createAttributeRecord } from "./util.js";
import {
	LPCM_BYTES_PER_FRAME,
	LPCM_MIME,
	getLpcmFrameCount,
} from "./lpcm.js";

const IMAGE_SIZE = 180;

export type ContentsEntry =
	| Omit<DlnaContainer, "parentId">
	| Omit<DlnaItem, "parentId">;

export interface ContainerResult {
	entries: ContentsEntry[];
	totalMatches?: number;
}

export class DlnaStructure {
	constructor(
		private readonly client: DataClient,
		private readonly authClient: AuthClient,
		private readonly playlistClient: ReadOnlyPlaylistClient,
		private readonly serverPort: number,
		private readonly getSearchSource: () => SearchSource | null,
	) {}

	async getContents(
		id: string,
		options: {
			offset: number;
			amount: number;
			serverIp: string;
			baseUrl: string;
		},
	): Promise<ContainerResult> {
		switch (id) {
			case "0":
				return {
					entries: [
						{
							id: "all_artists",
							type: "container",
							title: "All Artists",
						},
						{
							id: "all_albums",
							type: "container",
							title: "All Albums",
						},
						{
							id: "all_users",
							type: "container",
							title: "All Users",
						},
					],
				};
			case "all_artists": {
				const source = this.getSearchSource();
				let uuids: string[];
				let totalMatches = -1;

				let amount = Math.min(options.amount || 200, 200);
				if (amount < 0) {
					amount = 200;
				}
				const offset = options.offset;

				if (source) {
					const results = await source.search({
						entities: {
							artists: {
								page: Math.floor(offset / amount) + 1,
								limit: amount,
							},
						},
					});
					uuids = results.artists ?? [];
					totalMatches = results.artistTotal ?? 0;
				} else {
					totalMatches = await this.client.getArtistCount();
					uuids = await this.client.getArtistUuids(amount, offset);
				}

				const entries: ContentsEntry[] = Array(uuids.length).fill(null);

				const artists = await this.client.getArtists(uuids, {
					relations: {
						attributes: true,
					},
				});

				for (const artist of artists) {
					const index = uuids.indexOf(artist.uuid);
					if (index >= 0) {
						entries[index] = this.getArtistEntry(artist, options.serverIp, "");
					}
				}

				for (const [index, entry] of entries.entries()) {
					if (!entry) {
						entries[index] = {
							id: `artist/${uuids[index]}`,
							type: "container",
							title: "Unknown Artist",
							upnpClass: "object.container.person.musicArtist",
						};
					}
				}

				return {
					entries,
					totalMatches,
				};
			}
			case "all_albums": {
				const source = this.getSearchSource();
				let uuids: string[];
				let totalMatches = -1;

				let amount = Math.min(options.amount || 200, 200);
				if (amount < 0) {
					amount = 200;
				}
				const offset = options.offset;

				if (source) {
					const results = await source.search({
						entities: {
							albums: {
								page: Math.floor(offset / amount) + 1,
								limit: amount,
							},
						},
					});
					uuids = results.albums ?? [];
					totalMatches = results.albumTotal ?? 0;
				} else {
					totalMatches = await this.client.getAlbumCount();
					uuids = await this.client.getAlbumUuids(amount, offset);
				}

				const entries: ContentsEntry[] = Array(uuids.length).fill(null);

				const albums = await this.client.getAlbums(uuids, {
					relations: {
						attributes: true,
					},
				});

				for (const album of albums) {
					const index = uuids.indexOf(album.uuid);
					if (index >= 0) {
						entries[index] = this.getAlbumEntry(album, options.serverIp, "");
					}
				}

				for (const [index, entry] of entries.entries()) {
					if (!entry) {
						entries[index] = {
							id: `album/${uuids[index]}`,
							type: "container",
							title: "Unknown Album",
							upnpClass: "object.container.album.musicAlbum",
						};
					}
				}

				return {
					entries,
					totalMatches,
				};
			}
			case "all_users": {
				const users: { uuid: string; username: string }[] = [];

				await this.client.forEachUserId(async (uuid) => {
					const username = await this.authClient.getUsername(uuid);
					if (username) {
						users.push({ uuid, username });
					}
				});

				return {
					entries: users.map(({ uuid, username }) =>
						this.getUserEntry(uuid, username, options.serverIp, ""),
					),
					totalMatches: users.length,
				};
			}
		}

		const parts = id.split("/");

		if (parts[0] == "artist") {
			if (parts.length == 2) {
				const artist = await this.client.getArtist(parts[1]!, {
					relations: {
						albums: {
							attributes: true,
						},
					},
				});

				if (artist?.albums) {
					return {
						entries: [
							{
								type: "container",
								id: `artist/${parts[1]}/tracks`,
								title: "All Tracks",
								upnpClass: "object.container.musicContainer",
							},
							...(artist.albums
								.map(({ album }) => {
									if (!album) {
										return null;
									}

									return {
										type: "container",
										id: `album/${album.uuid}`,
										title:
											this.getAttributeValue(
												album?.attributes,
												"title",
												"string",
											) ?? "Unknown Album",
										upnpClass: "object.container.album.musicAlbum",
									} as ContentsEntry;
								})
								.filter((entry) => !!entry) as ContentsEntry[]),
						],
					};
				}
			}

			if (parts.length == 3 && parts[2] == "tracks") {
				const artist = await this.client.getArtist(parts[1]!, {
					relations: {
						tracks: {
							attributes: true,
							artists: {
								attributes: true,
							},
						},
					},
				});

				if (!artist?.tracks) {
					return {
						entries: [],
					};
				}

				const tracks = artist.tracks
					.map(({ track }) => track)
					.filter((track) => !!track);

				return {
					entries: tracks.map((track) =>
						this.getTrackEntry(track, options.serverIp, options.baseUrl, id),
					),
				};
			}
		}

		if (parts[0] == "album") {
			if (parts.length == 2) {
				const album = await this.client.getAlbum(parts[1]!, {
					relations: {
						tracks: {
							attributes: true,
							artists: {
								attributes: true,
							},
						},
					},
				});
				if (album?.tracks) {
					return {
						entries: album.tracks
							.map((track) => {
								if (!track.track) {
									return null;
								}

								return this.getTrackEntry(
									track.track,
									options.serverIp,
									options.baseUrl,
									"",
								);
							})
							.filter((track) => !!track) as DlnaItem[],
					};
				}
			}
		}

		if (parts[0] == "user") {
			if (parts.length == 2) {
				const playlistUuids = await this.playlistClient.getUserPlaylistUuids(
					parts[1]!,
				);

				const playlists = await this.playlistClient.getPlaylists(
					playlistUuids,
					{
						relations: {
							attributes: true,
						},
					},
				);

				return {
					entries: playlists
						.filter((playlist) => playlist.visibility == "public")
						.map((playlist) =>
							this.getPlaylistEntry(playlist, options.serverIp, ""),
						),
					totalMatches: playlists.length,
				};
			}
		}

		if (parts[0] == "playlist") {
			if (parts.length == 2) {
				const playlist = await this.playlistClient.getPlaylist(parts[1]!, {
					relations: {
						tracks: true,
					},
				});
				if (playlist?.visibility == "public" && playlist.tracks) {
					const allTrackUuids = playlist.tracks.map((track) => track.trackUuid);

					let amount = Math.min(options.amount || 200, 200);
					if (amount < 0) {
						amount = 200;
					}
					const pageUuids = allTrackUuids.slice(
						options.offset,
						options.offset + amount,
					);

					const tracks = await this.client.getTracks(pageUuids, {
						relations: {
							attributes: true,
							artists: {
								attributes: true,
							},
						},
					});
					const tracksByUuid = new Map(
						tracks.map((track) => [track.uuid, track]),
					);

					const entries: ContentsEntry[] = [];
					for (const uuid of pageUuids) {
						const track = tracksByUuid.get(uuid);
						if (track) {
							entries.push(
								this.getTrackEntry(
									track,
									options.serverIp,
									options.baseUrl,
									id,
								),
							);
						}
					}

					return {
						entries,
						totalMatches: allTrackUuids.length,
					};
				}
			}
		}

		throw new Error(`Unknown object ID "${id}"`);
	}

	async getTrackDuration(
		pluginId: string,
		libraryId: string,
		trackId: string,
	): Promise<number | null> {
		const track = await this.client.getTrack(pluginId, libraryId, trackId, {
			relations: {
				attributes: true,
			},
		});
		if (!track) {
			return null;
		}

		const attributes = createAttributeRecord(track.attributes ?? []);
		const duration = this.getAttributeValue(attributes, "duration", "decimal");
		return typeof duration == "number" &&
			Number.isFinite(duration) &&
			duration > 0
			? duration
			: null;
	}

	async getMetadata(
		id: string,
		options: {
			serverIp: string;
		},
	): Promise<Omit<DlnaContainer, "id"> | Omit<DlnaItem, "id">> {
		switch (id) {
			case "0":
				return {
					parentId: "-1",
					type: "container",
					title: "Root",
				};
			case "all_artists":
				return {
					parentId: "0",
					type: "container",
					title: "All Artists",
				};
			case "all_albums":
				return {
					parentId: "0",
					type: "container",
					title: "All Albums",
				};
			case "all_users": {
				return {
					parentId: "0",
					type: "container",
					title: "All Users",
				};
			}
		}

		const parts = id.split("/");

		if (parts[0] == "artist") {
			if (parts.length == 2) {
				const artist = await this.client.getArtist(parts[1]!, {
					relations: {
						attributes: true,
					},
				});
				if (artist) {
					return this.getArtistEntry(artist, options.serverIp, "all_artists");
				}
			}

			if (parts.length == 3 && parts[2] == "tracks") {
				return {
					parentId: `artist/${parts[1]}`,
					type: "container",
					title: "All Tracks",
					upnpClass: "object.container.musicContainer",
				};
			}
		}

		if (parts[0] == "album") {
			if (parts.length == 2) {
				const album = await this.client.getAlbum(parts[1]!, {
					relations: {
						attributes: true,
					},
				});
				if (album) {
					return this.getAlbumEntry(album, options.serverIp, "all_albums");
				}
			}
		}

		if (parts[0] == "user") {
			if (parts.length == 2) {
				const username = await this.authClient.getUsername(parts[1]!);
				if (username) {
					return this.getUserEntry(
						parts[1]!,
						username,
						options.serverIp,
						"all_users",
					);
				}
			}
		}

		if (parts[0] == "playlist") {
			if (parts.length == 2) {
				const playlist = await this.playlistClient.getPlaylist(parts[1]!, {
					relations: {
						attributes: true,
						owner: true,
					},
				});
				if (playlist) {
					const parentId = playlist.owner?.isUser
						? `user/${playlist.owner.userUuid}`
						: "all_users";
					return this.getPlaylistEntry(playlist, options.serverIp, parentId);
				}
			}
		}

		throw new Error(`Unknown object ID "${id}"`);
	}

	private getAttributeValue<T extends AttributeType>(
		attributes:
			| Record<string, SavedAttribute>
			| SavedAttribute[]
			| null
			| undefined,
		key: string,
		type: T,
	): SavedAttributeValues[T] | null {
		if (attributes && Array.isArray(attributes)) {
			attributes = createAttributeRecord(attributes);
		}

		const attribute = attributes?.[key];
		if (attribute?.type == type && attribute.values.length) {
			return attribute.values[0]! as SavedAttributeValues[T];
		}

		return null;
	}

	private getArtistString(
		artists: (SavedArtistTrack | SavedAlbumArtist)[] | undefined | null,
		attributes: Record<string, SavedAttribute>,
	) {
		if (artists) {
			const fullArtists = artists.map(({ artist, joinPhrase }) => ({
				...artist,
				joinPhrase,
			}));
			if (fullArtists.length) {
				let artistString = "";
				for (const [i, artist] of fullArtists.entries()) {
					const record = createAttributeRecord(artist?.attributes ?? []);
					const nameAttribute = record.name;
					if (nameAttribute?.type == "string" && nameAttribute.values.length) {
						artistString += nameAttribute.values[0];
						if (artist.joinPhrase) {
							artistString += artist.joinPhrase;
						} else if (i < fullArtists.length - 1) {
							artistString += ", ";
						}
					}
				}

				return artistString;
			}
		}

		let artistString = "";
		const attribute = attributes?.artist;
		if (attribute?.type == "string" && attribute.values.length) {
			for (const [i, name] of attribute.values.entries()) {
				artistString += name;
				if (i < attribute.values.length - 1) {
					artistString += ", ";
				}
			}
		}

		return artistString || null;
	}

	private getTrackEntry(
		track: SavedTrack,
		serverIp: string,
		baseUrl: string,
		parentId: string,
	): DlnaItem {
		const attributes = createAttributeRecord(track?.attributes ?? []);

		let albumArtUrl: string | undefined = undefined;

		const front = attributes?.front;
		if (front?.type == "buffer" && front.values.length) {
			const buffer = front.values[0]!;
			albumArtUrl = `http://${serverIp}:${this.serverPort}${buffer.url}?width=${IMAGE_SIZE}&height=${IMAGE_SIZE}`;
		}

		const duration = this.getAttributeValue(attributes, "duration", "decimal");
		const hasDuration =
			typeof duration == "number" &&
			Number.isFinite(duration) &&
			duration > 0;
		const lpcmFrameCount = hasDuration ? getLpcmFrameCount(duration) : 0;

		return {
			type: "item",
			id: `track/${track.uuid}`,
			title:
				this.getAttributeValue(attributes, "title", "string") || track.title,
			url: `${baseUrl}/stream/${track.pluginId}/${track.libraryId}/${track.trackId}`,
			duration: hasDuration ? duration : undefined,
			artist:
				this.getArtistString(track?.artists, attributes) ?? "Unknown Artist",
			albumArtUrl,
			parentId,
			mimeType: hasDuration && lpcmFrameCount > 0 ? LPCM_MIME : "audio/mpeg",
			size:
				hasDuration && lpcmFrameCount > 0
					? lpcmFrameCount * LPCM_BYTES_PER_FRAME
					: undefined,
		};
	}

	private getArtistEntry(
		artist: SavedArtist,
		serverIp: string,
		parentId: string,
	): DlnaContainer {
		const attributes = createAttributeRecord(artist?.attributes ?? []);

		let albumArtUrl: string | undefined = undefined;

		const thumb = attributes?.thumb;
		if (thumb?.type == "buffer" && thumb.values.length) {
			const buffer = thumb.values[0]!;
			albumArtUrl = `http://${serverIp}:${this.serverPort}${buffer.url}?width=${IMAGE_SIZE}&height=${IMAGE_SIZE}`;
		}

		return {
			id: `artist/${artist.uuid}`,
			parentId,
			type: "container",
			title:
				this.getAttributeValue(artist?.attributes, "name", "string") ??
				"Unknown Artist",
			upnpClass: "object.container.person.musicArtist",
			albumArtUrl,
		};
	}

	private getAlbumEntry(
		album: SavedAlbum,
		serverIp: string,
		parentId: string,
	): DlnaContainer {
		const attributes = createAttributeRecord(album?.attributes ?? []);

		let albumArtUrl: string | undefined = undefined;

		const front = attributes?.front;
		if (front?.type == "buffer" && front.values.length) {
			const buffer = front.values[0]!;
			albumArtUrl = `http://${serverIp}:${this.serverPort}${buffer.url}?width=${IMAGE_SIZE}&height=${IMAGE_SIZE}`;
		}

		return {
			id: `album/${album.uuid}`,
			parentId,
			type: "container",
			title:
				this.getAttributeValue(album?.attributes, "title", "string") ??
				"Unknown Album",
			upnpClass: "object.container.album.musicAlbum",
			albumArtUrl,
		};
	}

	private getUserEntry(
		uuid: string,
		username: string,
		serverIp: string,
		parentId: string,
	): DlnaContainer {
		return {
			id: `user/${uuid}`,
			parentId,
			type: "container",
			title: username,
			upnpClass: "object.container.person.musicArtist", // todo: find a better class
		};
	}

	private getPlaylistEntry(
		playlist: SavedPlaylist,
		serverIp: string,
		parentId: string,
	): DlnaContainer {
		const attributes = createAttributeRecord(playlist?.attributes ?? []);

		let albumArtUrl: string | undefined = undefined;

		const front = attributes?.front;
		if (front?.type == "buffer" && front.values.length) {
			const buffer = front.values[0]!;
			albumArtUrl = `http://${serverIp}:${this.serverPort}${buffer.url}?width=${IMAGE_SIZE}&height=${IMAGE_SIZE}`;
		}

		return {
			id: `playlist/${playlist.uuid}`,
			parentId,
			type: "container",
			title:
				this.getAttributeValue(playlist?.attributes, "title", "string") ??
				"Unknown Album",
			upnpClass: "object.container.album.musicAlbum",
			albumArtUrl,
		};
	}
}
