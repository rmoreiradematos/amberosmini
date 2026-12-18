import { useApi } from "../lib";
import { Badge, Page, Table, Td } from "../ui";

type Supplier = { id: string; name: string; role: "quoting" | "simulated"; quality: number; priceTier: string; leadTimeDays: number; paymentTerms: string };

const PRICE: Record<string, string> = { cheapest: "Cheapest", mid: "Mid-range", premium: "Most expensive" };

export function SuppliersPage() {
  const { data = [] } = useApi<Supplier[]>("/suppliers");
  return (
    <Page title="Suppliers">
      <p className="mb-4 max-w-[720px] text-[13px] text-muted">Amber calls suppliers Partners. Partner 1 sent the quotation you upload; Partners 2 and 3 are simulated by agents during the negotiation. These are their starting positions; a negotiation can move price, lead time and terms.</p>
      <Table head={["Partner", "Role", "Quality", "Price", "Lead time", "Payment terms"]}>
        {data.map((s) => (
          <tr key={s.id}>
            <Td className="font-medium">{s.name}</Td>
            <Td>
              <Badge tone={s.role === "quoting" ? "blue" : "gray"}>{s.role === "quoting" ? "Sent the quotation" : "Agent"}</Badge>
            </Td>
            <Td className="num">{s.quality.toFixed(1)}</Td>
            <Td>{PRICE[s.priceTier] ?? s.priceTier}</Td>
            <Td className="num">{s.leadTimeDays} days</Td>
            <Td>{s.paymentTerms}</Td>
          </tr>
        ))}
      </Table>
    </Page>
  );
}
