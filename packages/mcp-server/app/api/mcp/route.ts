import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { constantTimeTokenEqual } from '@pixel-media-library/shared';
import { createMediaLibraryMcpServer } from '@/src/tools';

export const runtime = 'nodejs';
export const maxDuration = 60;

function checkBearerAuth(request: Request): boolean {
  const expected = (process.env.MCP_API_KEY || process.env.PIXEL_MEDIA_MCP_API_KEY)?.trim();
  if (!expected) return false;
  const header = request.headers.get('authorization');
  if (!header || !header.startsWith('Bearer ')) return false;
  const provided = header.slice('Bearer '.length).trim();
  return constantTimeTokenEqual(provided, expected);
}

async function handleMcpRequest(request: Request): Promise<Response> {
  if (!checkBearerAuth(request)) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const server = createMediaLibraryMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch (err) {
    console.error('[mcp error]', err);
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  }
}

export async function POST(request: Request) {
  return handleMcpRequest(request);
}

export async function GET(request: Request) {
  return handleMcpRequest(request);
}

export async function DELETE(request: Request) {
  return handleMcpRequest(request);
}
