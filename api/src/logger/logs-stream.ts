import { Writable } from 'node:stream';
import type { Bus } from '@directus/memory';
import { nanoid } from 'nanoid';
import { useBus } from '../bus/index.js';

type PrettyType = 'basic' | 'http' | false;

const nodeId = nanoid(8);

export class LogsStream extends Writable {
	messenger: Bus;
	pretty: PrettyType;

	constructor(pretty: PrettyType) {
		super({ objectMode: true });
		this.messenger = useBus();
		this.pretty = pretty;
	}

	private publish(payload: string) {
		// Publishing must never take the process down: when Redis is unavailable the
		// publish promise rejects, and an unhandled rejection would crash Directus.
		// The failure is intentionally not logged here, as that log line would be
		// published to the same bus again.
		this.messenger.publish('logs', payload).catch(() => {});
	}

	override _write(chunk: string, _encoding: string, callback: (error?: Error | null) => void) {
		if (!this.pretty) {
			// keeping this string interpolation for performance on RAW logs
			this.publish(`{"log":${chunk},"nodeId":"${nodeId}"}`);
			return callback();
		}

		const log = JSON.parse(chunk);

		if (this.pretty === 'http' && log.req?.method && log.req?.url && log.res?.statusCode && log.responseTime) {
			this.publish(
				JSON.stringify({
					log: {
						level: log['level'],
						time: log['time'],
						msg: `${log.req.method} ${log.req.url} ${log.res.statusCode} ${log.responseTime}ms`,
					},
					nodeId: nodeId,
				}),
			);

			return callback();
		}

		this.publish(
			JSON.stringify({
				log: {
					level: log['level'],
					time: log['time'],
					msg: log['msg'],
				},
				nodeId: nodeId,
			}),
		);

		callback();
	}
}
