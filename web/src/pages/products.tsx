import { useNavigate, useSearch } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { num, useApi } from "../lib";
import { Page, Table, Td } from "../ui";

type Product = { id: string; sku: string; name: string | null; color: string };

/** The catalog. The search lives in the URL (?q=), so ⌘K and the Chief of Staff can link straight to a SKU. */
export function ProductsPage() {
  const { q = "" } = useSearch({ from: "/products" });
  const nav = useNavigate({ from: "/products" });
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  useEffect(() => {
    const t = setTimeout(() => {
      if (text !== q) void nav({ search: { q: text || undefined }, replace: true });
    }, 250);
    return () => clearTimeout(t);
  }, [text, q, nav]);
  const { data } = useApi<{ rows: Product[]; total: number }>(`/products?q=${encodeURIComponent(q)}`);

  return (
    <Page title="Products">
      <div className="mb-4 flex items-center gap-3">
        <label className="flex h-9 w-[360px] items-center gap-2 rounded-lg border border-edge px-3">
          <Search className="size-4 text-muted" />
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="SKU, family or product name" aria-label="Search products" className="flex-1 bg-transparent text-[13px] outline-none" />
        </label>
        <span className="text-[12.5px] text-muted">{data ? `${num(data.rows.length)}${data.rows.length === 200 ? "+" : ""} shown of ${num(data.total)} SKUs` : "Loading…"}</span>
      </div>
      <Table head={["SKU", "Product", "Color"]}>
        {data?.rows.map((p) => (
          <tr key={p.id}>
            <Td className="font-mono text-[12.5px]">{p.sku}</Td>
            <Td>{p.name ?? <span className="text-faint">No name in the catalog</span>}</Td>
            <Td>{p.color}</Td>
          </tr>
        ))}
      </Table>
    </Page>
  );
}
