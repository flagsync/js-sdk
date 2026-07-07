import { EventSource } from 'extended-eventsource';

import type { FsFlagSet } from '~config/types';
import type { FsSettings } from '~config/types.internal';

import { apiClientFactory } from '~api/api-client-factory';

import { FsIntervalEvent, IEventManager } from '~managers/event/types';
import type { ISyncManager } from '~managers/sync/types';

import { MESSAGE } from '~logger/messages';
import { formatMsg } from '~logger/utils';

const formatter = formatMsg.bind(null, 'stream-manager');

/**
 * The server emits a heartbeat every 25s to keep intermediaries (Cloudflare)
 * from closing the connection as idle. If nothing at all arrives for several
 * heartbeat periods, the connection is presumed half-dead and restarted.
 */
const STALE_CONNECTION_TIMEOUT_MS = 80_000;

export const streamManager = (
  settings: FsSettings,
  eventManager: IEventManager,
): ISyncManager => {
  const { urls, log, context } = settings;
  const { sdk } = apiClientFactory(settings);

  let es: EventSource | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let killed = false;
  let hasConnected = false;

  /**
   * Servers that support full-set sync send the entire evaluated value map
   * as named "flags" events. Once one is seen, legacy partial "message"
   * events are ignored to avoid applying the same change twice.
   */
  let serverSupportsFullSync = false;

  /**
   * Restart the connection if no event, heartbeat, or open arrives within
   * the stale window. Catches half-dead sockets that emit no error, which
   * `EventSource` would otherwise never recover from.
   */
  function resetWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      log.warn(formatter(MESSAGE.STREAM_STALE));
      es?.close();
      start();
    }, STALE_CONNECTION_TIMEOUT_MS);
  }

  /**
   * Updates emitted while the connection was down are lost — there is no
   * replay on reconnect — so fetch the full value map to converge the store.
   */
  async function resyncOnReconnect() {
    try {
      const res = await sdk.sdkControllerGetFlags({
        context,
      });
      eventManager.internal.emit(
        FsIntervalEvent.UPDATE_RECEIVED_FULL,
        res?.flags ?? {},
      );
      log.debug(formatter(MESSAGE.STREAM_RESYNC_SUCCESS));
    } catch (error) {
      log.error(formatter(MESSAGE.STREAM_RESYNC_FAILED), error?.toString());
    }
  }

  function start() {
    if (killed) {
      return;
    }

    /**
     * Create a new EventSource instance and listen for incoming flag updates.
     * Handlers close over `source` rather than the reassignable `es`, so a
     * lingering handler from a restarted connection can't act on the new one.
     */
    const source = new EventSource(
      `${urls.sse}/sse/sdk-updates/client?timestamp=${new Date().getTime()}`,
      {
        withCredentials: true,
        disableLogger: true,
        headers: {
          'x-ridgeline-key': settings.sdkKey,
          'x-ridgeline-user-ctx': JSON.stringify(context),
        },
      },
    );
    es = source;

    resetWatchdog();

    source.onopen = () => {
      log.debug(formatter(MESSAGE.STREAM_CONNECTED));
      resetWatchdog();
      if (hasConnected) {
        resyncOnReconnect();
      }
      hasConnected = true;
    };

    /**
     * Full-set sync: the server sends the entire evaluated value map, which
     * replaces the store. This is how flag creates and deletes take effect.
     */
    source.addEventListener('flags', (event: MessageEvent<any>) => {
      resetWatchdog();
      try {
        const flagSet = JSON.parse(event.data) as FsFlagSet;
        log.debug(formatter(MESSAGE.STREAM_FULL_SET_RECEIVED));
        serverSupportsFullSync = true;
        eventManager.internal.emit(
          FsIntervalEvent.UPDATE_RECEIVED_FULL,
          flagSet,
        );
      } catch (error) {
        log.error(formatter(MESSAGE.STREAM_MALFORMED_EVENT), error?.toString());
      }
    });

    /**
     * Heartbeats carry no data; they keep intermediaries from closing the
     * connection as idle and feed the staleness watchdog.
     */
    source.addEventListener('heartbeat', () => {
      resetWatchdog();
    });

    /**
     * Legacy partial update, merged into the store. Servers that send
     * full-set "flags" events also send these for older SDKs; ignore them
     * once full-set support has been observed.
     * @param event
     */
    source.onmessage = (event: MessageEvent<any>) => {
      resetWatchdog();
      if (serverSupportsFullSync) {
        return;
      }
      try {
        const flagSet = JSON.parse(event.data) as FsFlagSet;
        log.debug(formatter(MESSAGE.STREAM_MESSAGE_RECEIVED));
        eventManager.internal.emit(FsIntervalEvent.UPDATE_RECEIVED, flagSet);
      } catch (error) {
        log.error(formatter(MESSAGE.STREAM_MALFORMED_EVENT), error?.toString());
      }
    };

    source.onerror = (event: Event) => {
      switch (source.readyState) {
        case source.CONNECTING:
          log.debug(formatter(MESSAGE.STREAM_RECONNECT));
          break;
        case source.OPEN:
          log.debug(formatter(MESSAGE.STREAM_CONN_OPEN));
          break;
        case source.CLOSED:
          log.debug(formatter(MESSAGE.STREAM_CONN_CLOSE));
          break;
        default:
          log.debug(
            `${formatter(MESSAGE.STREAM_UNKNOWN_EVENT_STATE)}: "${source.readyState}"`,
            event.toString(),
          );
      }
    };
  }

  function kill() {
    killed = true;
    clearTimeout(watchdog);
    if (es) {
      log.debug(formatter(MESSAGE.STREAM_CONN_CLOSING));
      es.close();
    }
  }

  return {
    start,
    kill,
  };
};
