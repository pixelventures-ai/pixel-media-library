export const metadata = {
  title: 'Pixel Media Library MCP Server',
  description: 'Remote Streamable HTTP MCP Server for Pixel Media Library',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
