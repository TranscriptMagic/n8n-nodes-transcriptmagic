import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IHttpRequestOptions,
	INode,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';
import { version as PACKAGE_VERSION } from '../../package.json';

// Read package version at module load so the X-TM-Client header always
// reflects the running version of the node.
const CLIENT_HEADER = `n8n@${PACKAGE_VERSION}`;
const BASE_URL = 'https://api.transcriptmagic.com';

type Platform =
	| 'youtube'
	| 'tiktok'
	| 'instagram'
	| 'facebook'
	| 'linkedin'
	| 'rumble'
	| 'twitter'
	| 'twitch'
	| 'kick';

const PLATFORM_PATHS: Record<Platform, string> = {
	youtube: '/api/youtube/transcript',
	tiktok: '/api/tiktok/transcript',
	instagram: '/api/instagram/transcript',
	facebook: '/api/facebook/transcript',
	linkedin: '/api/linkedin/transcript',
	rumble: '/api/rumble/transcript',
	twitter: '/api/twitter/transcript',
	twitch: '/api/twitch/transcript',
	kick: '/api/kick/transcript',
};

// Best-effort extraction of plain transcript text from per-platform responses.
// Mirrors the same shapes the worker handles in handleTranscriptCore:
//   - data.transcript (string)
//   - data.transcript ([string | {text}])
//   - data.transcripts ([string | {text}])
//   - data.text (string)
// YouTube also exposes a pre-joined `transcript_only_text` field that's
// cheaper than walking the timed segment array.
function extractText(platform: Platform, body: JsonObject): string {
	if (platform === 'youtube' && typeof body.transcript_only_text === 'string') {
		return body.transcript_only_text;
	}
	if (typeof body.transcript === 'string') return body.transcript;
	if (Array.isArray(body.transcript)) {
		return body.transcript.map(segmentText).filter(Boolean).join(' ');
	}
	if (Array.isArray(body.transcripts)) {
		return body.transcripts.map(segmentText).filter(Boolean).join(' ');
	}
	if (typeof body.text === 'string') return body.text;
	return '';
}

function segmentText(seg: unknown): string {
	if (typeof seg === 'string') return seg;
	if (seg && typeof seg === 'object' && 'text' in seg) {
		const t = (seg as { text?: unknown }).text;
		return typeof t === 'string' ? t : '';
	}
	return '';
}

export class TranscriptMagic implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'TranscriptMagic',
		name: 'transcriptMagic',
		icon: 'file:transcriptMagic.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Fetch transcripts from YouTube, TikTok, Instagram, Facebook, LinkedIn, Rumble, and X (Twitter) videos, and Twitch and Kick clips, via TranscriptMagic.',
		defaults: {
			name: 'TranscriptMagic',
		},
		inputs: ['main'],
		outputs: ['main'],
		credentials: [
			{
				name: 'transcriptMagicApi',
				required: true,
			},
		],
		requestDefaults: {
			baseURL: BASE_URL,
			headers: {
				'Content-Type': 'application/json',
			},
		},
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Transcript', value: 'transcript' },
					{ name: 'Account', value: 'account' },
				],
				default: 'transcript',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['transcript'] } },
				options: [
					{
						name: 'Facebook',
						value: 'facebook',
						action: 'Fetch a transcript from facebook',
						description: 'Fetch a transcript from a Facebook video URL',
					},
					{
						name: 'Instagram',
						value: 'instagram',
						action: 'Fetch a transcript from instagram',
						description: 'Fetch a transcript from an Instagram video URL',
					},
					{
						name: 'Kick',
						value: 'kick',
						action: 'Fetch a transcript from kick',
						description: 'Fetch a transcript from a Kick clip URL (clips only, not VODs or live streams)',
					},
					{
						name: 'LinkedIn',
						value: 'linkedin',
						action: 'Fetch a transcript from linkedin',
						description: 'Fetch a transcript from a LinkedIn post URL',
					},
					{
						name: 'Rumble',
						value: 'rumble',
						action: 'Fetch a transcript from rumble',
						description: 'Fetch a transcript from a Rumble video URL',
					},
					{
						name: 'TikTok',
						value: 'tiktok',
						action: 'Fetch a transcript from tiktok',
						description: 'Fetch a transcript from a TikTok video URL',
					},
					{
						name: 'Twitch',
						value: 'twitch',
						action: 'Fetch a transcript from twitch',
						description: 'Fetch a transcript from a Twitch clip URL (clips only, not VODs or live streams)',
					},
					{
						name: 'X (Twitter)',
						value: 'twitter',
						action: 'Fetch a transcript from x',
						description: 'Fetch a transcript from an X (Twitter) video tweet URL (under 2 minutes)',
					},
					{
						name: 'YouTube',
						value: 'youtube',
						action: 'Fetch a transcript from youtube',
						description: 'Fetch a transcript from a YouTube video URL',
					},
				],
				default: 'youtube',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['account'] } },
				options: [
					{
						name: 'Get Credit Balance',
						value: 'getBalance',
						action: 'Get current credit balance',
						description: 'Read the credit balance and plan for the API key. Does not consume a credit.',
					},
				],
				default: 'getBalance',
			},
			{
				displayName: 'URL',
				name: 'url',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'https://www.youtube.com/watch?v=…',
				description: 'The video URL to transcribe',
				displayOptions: { show: { resource: ['transcript'] } },
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				displayOptions: { show: { resource: ['transcript'] } },
				options: [
					{
						displayName: 'Output Format',
						name: 'outputFormat',
						type: 'options',
						options: [
							{
								name: 'Normalized',
								value: 'normalized',
								description: 'Return text, platform, credits, and URL — hides per-platform response-shape differences',
							},
							{
								name: 'Raw',
								value: 'raw',
								description: 'Return the upstream API response verbatim',
							},
						],
						default: 'normalized',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;

				let responseBody: JsonObject;

				if (resource === 'account' && operation === 'getBalance') {
					responseBody = await callTranscriptMagic.call(this, {
						method: 'GET',
						url: '/api/balance',
					});
					returnData.push({ json: responseBody, pairedItem: { item: i } });
					continue;
				}

				if (resource === 'transcript') {
					const platform = operation as Platform;
					const path = PLATFORM_PATHS[platform];
					if (!path) {
						throw new NodeOperationError(this.getNode(), `Unknown platform: ${platform}`, {
							itemIndex: i,
						});
					}

					const url = (this.getNodeParameter('url', i) as string).trim();
					if (!url) {
						throw new NodeOperationError(this.getNode(), 'URL is required', { itemIndex: i });
					}

					const options = this.getNodeParameter('options', i, {}) as {
						outputFormat?: 'normalized' | 'raw';
					};
					const outputFormat = options.outputFormat ?? 'normalized';

					let response = await callTranscriptMagicFull.call(this, {
						method: 'POST',
						url: path,
						body: { url },
					});

					// Long videos (Instagram over 2 minutes) are transcribed as a job. The API
					// holds the request ~25 s, then answers 202 { status: 'processing', jobId }.
					// Wait for the job, then ask again: the finished job is reused (never
					// charged twice) and comes back in the platform's normal response shape.
					if (response.statusCode === 202 && response.body.status === 'processing') {
						const job = await waitForTranscriptJob.call(this, response.body.jobId, i);
						response = await callTranscriptMagicFull.call(this, {
							method: 'POST',
							url: path,
							body: { url },
						});
						if (response.statusCode === 202) {
							// Still reported as processing (e.g. a cache miss mid-finish): use the
							// finished job's text in the Instagram shape.
							response = {
								statusCode: 200,
								body: {
									transcripts: [{ text: typeof job.transcript === 'string' ? job.transcript : '' }],
									longVideo: true,
								},
							};
						}
					}
					responseBody = response.body;

					if (outputFormat === 'raw') {
						returnData.push({ json: responseBody, pairedItem: { item: i } });
					} else {
						returnData.push({
							json: {
								text: extractText(platform, responseBody),
								platform,
								credits: typeof responseBody.credits === 'number' ? responseBody.credits : null,
								url,
							},
							pairedItem: { item: i },
						});
					}
					continue;
				}

				throw new NodeOperationError(
					this.getNode(),
					`Unknown resource/operation: ${resource}/${operation}`,
					{ itemIndex: i },
				);
			} catch (error) {
				if (this.continueOnFail()) {
					const json: JsonObject = { error: (error as Error).message };
					const upgradeUrl = apiErrorBody(error)?.upgradeUrl;
					if (typeof upgradeUrl === 'string') json.upgradeUrl = upgradeUrl;
					returnData.push({ json, pairedItem: { item: i } });
					continue;
				}
				throw error;
			}
		}

		return [returnData];
	}
}

// Poll GET /api/podcast/jobs/:id (free) until a long-video job finishes.
const JOB_POLL_MS = 5_000;
const JOB_WAIT_MS = 10 * 60_000;

async function waitForTranscriptJob(
	this: IExecuteFunctions,
	jobId: unknown,
	itemIndex: number,
): Promise<JsonObject> {
	if (typeof jobId !== 'string' || !jobId) {
		throw new NodeOperationError(
			this.getNode(),
			'This is a longer video and it is still transcribing. Run the node again in a minute; you will not be charged twice.',
			{ itemIndex },
		);
	}
	const deadline = Date.now() + JOB_WAIT_MS;
	while (Date.now() < deadline) {
		await sleep(JOB_POLL_MS);
		let job: JsonObject;
		try {
			job = await callTranscriptMagic.call(this, {
				method: 'GET',
				url: `/api/podcast/jobs/${encodeURIComponent(jobId)}`,
			});
		} catch {
			continue; // transient: keep waiting until the deadline
		}
		if (job.status === 'done') return job;
		if (job.status === 'failed') {
			const err = job.error as { message?: string } | undefined;
			throw new NodeOperationError(
				this.getNode(),
				err?.message || 'The video could not be transcribed. You were not charged.',
				{ itemIndex },
			);
		}
	}
	throw new NodeOperationError(
		this.getNode(),
		`Still transcribing after ${JOB_WAIT_MS / 60_000} minutes (job ${jobId}). Run the node again later; you will not be charged twice.`,
		{ itemIndex },
	);
}

async function callTranscriptMagic(
	this: IExecuteFunctions,
	opts: { method: 'GET' | 'POST'; url: string; body?: JsonObject },
): Promise<JsonObject> {
	return (await callTranscriptMagicFull.call(this, opts)).body;
}

// Wrap the credentialed HTTP request so we can stamp the X-TM-Client header
// and honor 429 Retry-After with a single retry.
async function callTranscriptMagicFull(
	this: IExecuteFunctions,
	opts: { method: 'GET' | 'POST'; url: string; body?: JsonObject },
): Promise<{ statusCode: number; body: JsonObject }> {
	const requestOptions: IHttpRequestOptions = {
		method: opts.method,
		url: `${BASE_URL}${opts.url}`,
		json: true,
		headers: {
			'X-TM-Client': CLIENT_HEADER,
		},
		returnFullResponse: true,
	};

	if (opts.body !== undefined) {
		requestOptions.body = opts.body;
	}

	const send = async () =>
		(await this.helpers.httpRequestWithAuthentication.call(
			this,
			'transcriptMagicApi',
			requestOptions,
		)) as { statusCode: number; headers: Record<string, string | string[]>; body: JsonObject };

	let response;
	try {
		response = await send();
	} catch (error) {
		// Single retry on 429 Retry-After
		const errAny = error as { httpCode?: string | number; response?: { headers?: Record<string, string | string[]>; statusCode?: number } };
		const status = Number(errAny.httpCode ?? errAny.response?.statusCode ?? 0);
		if (status !== 429) {
			throw toApiError(this.getNode(), error);
		}
		const retryAfter = headerValue(errAny.response?.headers, 'retry-after');
		const delayMs = (parseInt(retryAfter || '5', 10) || 5) * 1000;
		await sleep(delayMs);
		try {
			response = await send();
		} catch (retryError) {
			throw toApiError(this.getNode(), retryError);
		}
	}

	return { statusCode: response.statusCode, body: response.body };
}

// The API answers errors with `{ error, code?, message?, upgradeUrl? }`, where
// `message` is written for the user (e.g. no_credits: "You're out of credits. Add
// more at <url>"). NodeApiError would replace it with a generic status line such as
// "Forbidden - perhaps check your credentials?", and Continue on Fail only keeps
// the message, so put the API's message first and its upgradeUrl in the description.
function toApiError(node: INode, error: unknown): NodeApiError {
	const apiError =
		error instanceof NodeApiError ? error : new NodeApiError(node, error as JsonObject);
	const body = apiErrorBody(error) ?? apiErrorBody(apiError);
	const message = typeof body?.message === 'string' ? body.message.trim() : '';
	const upgradeUrl = typeof body?.upgradeUrl === 'string' ? body.upgradeUrl : '';
	if (message) {
		apiError.message = message;
		apiError.description = upgradeUrl
			? `Add credits or pick a plan: ${upgradeUrl}`
			: apiError.description;
	}
	return apiError;
}

function apiErrorBody(error: unknown): JsonObject | undefined {
	const e = error as {
		context?: { data?: unknown };
		response?: { data?: unknown; body?: unknown };
		cause?: { response?: { data?: unknown } };
	} | null;
	const candidates = [e?.context?.data, e?.response?.data, e?.response?.body, e?.cause?.response?.data];
	for (const c of candidates) {
		if (c && typeof c === 'object' && !Array.isArray(c)) return c as JsonObject;
	}
	return undefined;
}

function headerValue(
	headers: Record<string, string | string[]> | undefined,
	name: string,
): string | undefined {
	if (!headers) return undefined;
	const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
	if (!key) return undefined;
	const v = headers[key];
	return Array.isArray(v) ? v[0] : v;
}
