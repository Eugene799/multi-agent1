'use client';

import React, { useEffect, useRef, useState } from 'react';

const TURNSTILE_SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

type TurnstileRenderOptions = {
  sitekey: string;
  action: string;
  theme?: 'light' | 'dark' | 'auto';
  callback?: (token: string) => void;
  'expired-callback'?: () => void;
  'error-callback'?: () => void;
  'timeout-callback'?: () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  remove: (widgetId: string) => void;
  reset: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let turnstileScriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileScript(): Promise<TurnstileApi> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Turnstile needs a browser.'));
  }
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (turnstileScriptPromise) return turnstileScriptPromise;

  turnstileScriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-forgepilot-turnstile]'
    );
    const reuseExisting = Boolean(existing && existing.dataset.forgepilotLoaded !== 'true');
    const script = reuseExisting && existing ? existing : document.createElement('script');

    const fail = (message: string) => {
      turnstileScriptPromise = null;
      script.remove();
      reject(new Error(message));
    };
    const onLoad = () => {
      script.dataset.forgepilotLoaded = 'true';
      if (window.turnstile) resolve(window.turnstile);
      else fail('Turnstile API did not load.');
    };
    const onError = () => fail('Turnstile script failed to load.');

    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });

    if (!reuseExisting) {
      existing?.remove();
      script.src = TURNSTILE_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.dataset.forgepilotTurnstile = 'true';
      document.head.appendChild(script);
    }
  });
  return turnstileScriptPromise;
}

export function TurnstileWidget({
  siteKey,
  action,
  resetKey,
  onToken,
  className = '',
}: {
  siteKey: string;
  action: string;
  resetKey: number;
  onToken: (token: string) => void;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onTokenRef = useRef(onToken);
  const [loadError, setLoadError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    onTokenRef.current = onToken;
  }, [onToken]);

  useEffect(() => {
    if (!siteKey) return;
    let cancelled = false;
    let widgetId: string | null = null;

    loadTurnstileScript()
      .then((api) => {
        if (cancelled) return;
        const container = containerRef.current;
        if (!container) {
          setLoadError(true);
          return;
        }
        setLoadError(false);
        container.replaceChildren();
        widgetId = api.render(container, {
          sitekey: siteKey,
          action,
          theme: 'light',
          callback: (token) => {
            if (!cancelled) onTokenRef.current(token);
          },
          'expired-callback': () => {
            if (cancelled) return;
            onTokenRef.current('');
            if (widgetId) {
              try {
                api.reset(widgetId);
              } catch {
                // A fresh widget is drawn on the next render.
              }
            }
          },
          'error-callback': () => {
            if (!cancelled) onTokenRef.current('');
          },
          'timeout-callback': () => {
            if (!cancelled) onTokenRef.current('');
          },
        });
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError(true);
          onTokenRef.current('');
        }
      });

    return () => {
      cancelled = true;
      if (widgetId && window.turnstile) {
        try {
          window.turnstile.remove(widgetId);
        } catch {
          // The widget can already be gone when the page unloads.
        }
      }
    };
  }, [siteKey, action, resetKey, retryCount]);

  if (!siteKey) return null;

  return (
    <div className={className}>
      <div ref={containerRef} className="min-h-[65px]" />
      {loadError && (
        <p className="text-xs leading-relaxed text-red-800" role="alert">
          Could not load the bot check.{' '}
          <button
            type="button"
            onClick={() => {
              setLoadError(false);
              setRetryCount((count) => count + 1);
            }}
            className="font-medium underline"
          >
            Retry
          </button>
        </p>
      )}
    </div>
  );
}
