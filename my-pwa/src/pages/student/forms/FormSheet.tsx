import { forwardRef, type ReactNode } from "react";
import { PsuSeal } from "../../../brand";
import { campusOf, isLine, styledOf, type Block, type Cell, type DocMeta, type Run, type Signature } from "./formModel";

/*
|--------------------------------------------------------------------------
| ONE FORM ON AN A4 SHEET (Fill and print, November 2026)
|--------------------------------------------------------------------------
|
| The university's head (the seal, the form's title, the university and
| campus, the form's code at the top right), then the form's blocks
| (formModel.ts): a table only where the form has one, one per section.
| A `frame` form sits in one ruled frame, as its official file does
| (DocMeta in formModel.ts); the others have no border round the page. Arial, 10 pt, on a 210 x 297 mm
| sheet with its own margins, so it prints the same from any browser.
| This element is what Print sends to the printer and what Save makes the
| PDF from (formOutput.ts). Styles: index.css, "pf-".
|
*/

function runs(list: Run[]): ReactNode {
  return list.map((run, index) => {
    if (typeof run === "string")
      return (
        <span key={index}>
          {run.split("\n").map((piece, line) => (
            <span key={line}>
              {line > 0 && <br />}
              {piece}
            </span>
          ))}
        </span>
      );
    if (!isLine(run)) {
      const { t, b, i, u } = styledOf(run);
      let shown: ReactNode = t;
      if (u) shown = <u>{shown}</u>;
      if (i) shown = <i>{shown}</i>;
      if (b) shown = <b>{shown}</b>;
      return <span key={index}>{shown}</span>;
    }
    return (
      <span key={index} className={`pf-line pf-line--${run.w}`}>
        {(run.upper ? run.v.toUpperCase() : run.v) || " "}
      </span>
    );
  });
}

function SignatureBox({ item }: { item: Signature }) {
  return (
    <div className="pf-sig">
      {/* A blank lead keeps its line's height, so a signature sits level with a "Noted:" beside it. */}
      {item.lead && <p className={`pf-sig-lead ${item.leadBold ? "pf-bold" : ""}`}>{item.lead.trim() ? item.lead : String.fromCharCode(160)}</p>}
      <p className="pf-sig-name">{item.name?.trim() || " "}</p>
      <p className="pf-sig-title">{item.title}</p>
      {item.after && (
        <div className="pf-sig-after">
          {item.after.map((row, index) => (
            <p key={index}>{runs(row)}</p>
          ))}
        </div>
      )}
    </div>
  );
}

const CHECK = String.fromCharCode(0x2713);

function TableCell({ cell, rowMm, labelsBold }: { cell: Cell; rowMm?: number; labelsBold?: boolean }) {
  const content = cell.label ? cell.text : cell.v;
  // A form that prints its labels in bold: every label, unless the cell says `bold: false`.
  const bold = cell.bold ?? (cell.label && labelsBold ? true : undefined);
  const className = [
    cell.label ? `pf-label ${cell.head ? "pf-label--head" : ""}` : "pf-value",
    cell.plain ? "pf-plain" : "",
    bold ? "pf-bold" : bold === false ? "pf-unbold" : "",
    cell.italic ? "pf-italic" : "",
    cell.top ? "pf-top" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <td
      colSpan={cell.span}
      rowSpan={cell.rows}
      className={className}
      style={{ textAlign: cell.align, fontSize: cell.size ? `${cell.size}pt` : undefined, height: rowMm ? `${rowMm}mm` : undefined }}
    >
      {cell.mark === "check" ? (
        <span className="pf-check">{CHECK}</span>
      ) : cell.mark === "circle" ? (
        <span className="pf-circle">{content}</span>
      ) : cell.firstBold && content ? (
        <>
          <b>{content.split("\n")[0]}</b>
          {content.includes("\n") && "\n" + content.split("\n").slice(1).join("\n")}
        </>
      ) : (
        content
      )}
    </td>
  );
}

function BlockView({ block, labelsBold }: { block: Block; labelsBold?: boolean }) {
  switch (block.kind) {
    case "section":
      return <h3 className="pf-section">{block.title}</h3>;
    case "gap":
      return <div style={{ height: `${block.mm}mm` }} />;
    case "para":
      return <p style={block.size ? { fontSize: `${block.size}pt` } : undefined} className={`pf-para ${block.italic ? "pf-para--italic" : ""} ${block.align === "left" ? "pf-para--left" : block.align === "center" ? "pf-para--center" : ""}`}>{runs(block.runs)}</p>;
    case "list":
      return (
        <ol className={`pf-list ${block.style === "alpha" ? "pf-list--alpha" : ""}`}>
          {block.items.map((item, index) => (
            <li key={index}>{runs(item)}</li>
          ))}
        </ol>
      );
    case "signatures":
      return (
        <div className={`pf-sigs ${block.columns === 1 ? "pf-sigs--one" : ""} ${block.align ? `pf-sigs--${block.align}` : ""} ${block.ruled ? "pf-sigs--ruled" : ""}`}>
          {block.items.map((item, index) => (
            <SignatureBox key={index} item={item} />
          ))}
        </div>
      );
    case "box":
      return (
        <div className="pf-box" style={{ minHeight: `${block.mm}mm` }}>
          <p className="pf-box-title">{block.title}</p>
          <p className="pf-box-text">{block.text}</p>
        </div>
      );
    case "checks":
      return (
        <ul className={`pf-checks ${block.columns === 2 ? "pf-checks--two" : ""} ${block.italic ? "pf-para--italic" : ""}`}>
          {block.items.map((item) => (
            <li key={item.text}>
              <span className="pf-tick">{item.on ? CHECK : ""}</span>
              {item.text}
            </li>
          ))}
        </ul>
      );
    case "table": {
      const headCount = block.head ?? 0;
      const row = (cells: Cell[], rowIndex: number) => (
        <tr key={rowIndex}>
          {cells.map((cell, index) => (
            <TableCell key={index} cell={cell} labelsBold={labelsBold} rowMm={rowIndex >= headCount ? block.rowMm : undefined} />
          ))}
        </tr>
      );
      return (
        <table className="pf-table">
          <colgroup>
            {block.cols.map((width, index) => (
              <col key={index} style={{ width: `${width}%` }} />
            ))}
          </colgroup>
          {headCount > 0 && <thead>{block.rows.slice(0, headCount).map(row)}</thead>}
          <tbody>
            {block.rows.slice(headCount).map((cells, index) => row(cells, index + headCount))}
            {Array.from({ length: block.empty ?? 0 }, (_, rowIndex) => (
              <tr key={`empty-${rowIndex}`} className="pf-empty">
                {block.cols.map((_, index) => (
                  <td key={index} style={block.rowMm ? { height: `${block.rowMm}mm` } : undefined} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
  }
}

const FormSheet = forwardRef<HTMLElement, { meta: DocMeta; blocks: Block[]; campus?: string }>(function FormSheet({ meta, blocks, campus = "Lingayen" }, ref) {
  const heading = (meta.heading ?? meta.title).split("\n");
  const seal = (
    <span className="pf-seal">
      <PsuSeal size={76} clearSpace={false} decorative />
    </span>
  );
  const classes = [
    "pf-page",
    `pf-page--${meta.key}`,
    meta.compact ? "pf-page--compact" : "",
    meta.frame ? "pf-page--frame" : "",
    meta.uprightTitles ? "pf-page--upright" : "",
  ];
  return (
    <article ref={ref} className={classes.filter(Boolean).join(" ")} aria-label={meta.title}>
      {meta.code && (
        <p className="pf-code">
          {meta.code.code}
          <br />
          {meta.code.rev}
          <br />
          {meta.code.date}
        </p>
      )}
      <div className="pf-frame">
        {/* A framed form: the seal at the left of the title, in a ruled box. Otherwise the seal stands at the title's right. */}
        <header className="pf-head">
          {meta.frame ? seal : <span className="pf-seal pf-seal--balance" aria-hidden="true" />}
          <span className="pf-titles">
            {heading.map((text, index) => (
              <span key={index} className="pf-title">
                {text}
              </span>
            ))}
            <span className="pf-university">PANGASINAN STATE UNIVERSITY</span>
            <span className={`pf-campus ${meta.campusPlain ? "" : "pf-campus--marked"}`}>{campusOf(campus)} Campus</span>
          </span>
          {meta.frame ? <span className="pf-seal pf-seal--balance" aria-hidden="true" /> : seal}
        </header>
        <div className="pf-body">
          {blocks.map((block, index) => (
            <BlockView key={index} block={block} labelsBold={meta.labels === "bold"} />
          ))}
        </div>
      </div>
    </article>
  );
});

export default FormSheet;
