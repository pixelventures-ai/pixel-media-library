export default function HomePage() {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: '2rem', maxWidth: '640px' }}>
      <h1>Pixel Media Library MCP Server</h1>
      <p>
        Remote Streamable HTTP MCP endpoint: <code>/api/mcp</code> (Bearer auth required).
      </p>
      <p>
        Health endpoint: <code>/api/health</code>.
      </p>
    </main>
  );
}
