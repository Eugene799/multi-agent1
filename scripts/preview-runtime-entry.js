// Bundled once by scripts/build-preview-runtime.mjs into the string that every
// published preview Worker inlines. A preview keeps no imports of its own, so
// the built page runs from one self-contained asset.
import * as React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';

globalThis.__FORGEPILOT_PREVIEW_RUNTIME__ = { React, createRoot, hydrateRoot };
