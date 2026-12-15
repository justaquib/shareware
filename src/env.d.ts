/**
 * Imports the SVG file as a React component.
 * @requires [@rsbuild/plugin-svgr](https://npmjs.com/package/@rsbuild/plugin-svgr)
 */
declare module '*.svg?react' {
  import type { FunctionComponent, SVGProps } from 'react';
  const ReactComponent: FunctionComponent<SVGProps<SVGSVGElement>>;
  export default ReactComponent;
}

interface ImportMetaEnv {
  readonly PUBLIC_GOOGLE_CLIENT_ID?: string;
  /** Sync WebSocket origin for split hosting, e.g. wss://shareware-sync.<account>.workers.dev (Cloudflare worker). */
  readonly PUBLIC_SYNC_WS_URL?: string;
  /** Download server origin (Node server with yt-dlp) for static hosting, e.g. https://downloads.example.com. */
  readonly PUBLIC_DOWNLOAD_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
