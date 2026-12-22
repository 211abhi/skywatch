import Link from 'next/link';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * An answer as Markdown. HTML in it is not interpreted, pictures are dropped, and only links to events work:
 * a model that was tricked by text in the footage cannot make the browser load or open anything else.
 */
export function Answer({ text }: { text: string }) {
  const order: string[] = [];
  const linked = text.replace(/\[event:([0-9a-f-]{36})\]/g, (_, id: string) => {
    if (!order.includes(id)) order.push(id);
    return `[event ${order.indexOf(id) + 1}](/events/${id})`;
  });
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      disallowedElements={['img']}
      components={{
        a: ({ href, children }) =>
          href && /^\/events\/[0-9a-f-]{36}$/.test(href) ? <Link className="cite" href={href}>{children}</Link> : <>{children}</>,
        h1: 'h3', h2: 'h3', h4: 'h3', h5: 'h3', h6: 'h3',
      }}
    >
      {linked}
    </Markdown>
  );
}
