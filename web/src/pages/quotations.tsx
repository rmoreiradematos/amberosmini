import { Link, useNavigate } from "@tanstack/react-router";
import { FileUp } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { ago, api, useAction, useApi } from "../lib";
import { Empty, Page, Table, Td } from "../ui";

type QuotationSummary = {
  id: string;
  fileName: string;
  supplier?: string;
  currency: string;
  lineCount: number;
  createdAt: string;
};

type Quotation = { id: string };

/** Upload drop zone and the list of quotations already parsed. */
export function QuotationsPage() {
  const nav = useNavigate();
  const { data = [], isLoading } = useApi<QuotationSummary[]>("/quotations");
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const upload = useAction(async (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return api.upload<Quotation>("/quotations", form);
  }, (q) => void nav({ to: "/quotations/$id", params: { id: q.id } }));

  const onFiles = useCallback(
    (files: FileList | null) => {
      const file = files?.[0];
      if (file) upload.mutate(file);
    },
    [upload],
  );

  return (
    <Page title="Quotations">
      <p className="mb-4 max-w-[720px] text-[13px] text-muted">Amber calls this Quotes. Drop a supplier spreadsheet, review the lines, then start a negotiation.</p>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        onDragEnter={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          onFiles(e.dataTransfer.files);
        }}
        disabled={upload.isPending}
        className={`mb-6 flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center transition-colors ${
          dragging ? "border-brand bg-brand/5" : "border-edge bg-[#fafafa] hover:border-ink/30 hover:bg-white"
        }`}
      >
        <FileUp className="size-5 text-muted" strokeWidth={1.6} />
        <div className="text-[14px] font-medium">{upload.isPending ? "Uploading…" : "Drop an XLSX quotation here"}</div>
        <div className="text-[12.5px] text-muted">or click to choose a file · max 5 MB</div>
        <input
          ref={inputRef}
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="hidden"
          onChange={(e) => {
            onFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </button>

      {isLoading ? (
        <p className="text-[13px] text-muted">Loading…</p>
      ) : data.length === 0 ? (
        <Empty>No quotations yet. Upload a supplier spreadsheet to review lines and start a negotiation.</Empty>
      ) : (
        <Table head={["File", "Supplier", "Lines", "Uploaded"]}>
          {data.map((q) => (
            <tr key={q.id} className="hover:bg-hover/60">
              <Td>
                <Link to="/quotations/$id" params={{ id: q.id }} className="font-medium text-ink hover:underline">
                  {q.fileName}
                </Link>
              </Td>
              <Td>{q.supplier ?? <span className="text-faint">Unknown</span>}</Td>
              <Td className="num">{q.lineCount}</Td>
              <Td className="text-muted">{ago(q.createdAt)}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Page>
  );
}
