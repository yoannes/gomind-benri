// Both SVGs use the pixel coordinates of the original 1984 × 793 artwork in docs/benri-logo.png.
function Mascot() {
  return (
    <>
      <g fill="var(--accent)">
        <path d="M229 493C324 366 372 261 454 261C531 261 609 392 728 484C783 528 715 607 661 553L519 406C483 370 436 369 405 405L300 553C263 599 196 552 229 493Z" />
        <path
          d="M598 289L641 231M668 334L714 274"
          stroke="var(--accent)"
          strokeWidth="58"
          strokeLinecap="round"
        />
      </g>
      <rect x="406" y="463" width="30" height="71" rx="15" />
      <rect x="488" y="463" width="30" height="71" rx="15" />
    </>
  );
}

export function BenriMark() {
  return (
    <svg className="benri-mark" viewBox="216 200 536 376" fill="currentColor" aria-hidden="true">
      <Mascot />
    </svg>
  );
}

export function SidebarBrand() {
  return (
    <div className="sidebar-drag">
      <svg viewBox="216 200 1550 376" fill="currentColor" role="img" aria-label="Benri">
        <title>Benri</title>
        <Mascot />
        <g className="brand-wordmark" fillRule="evenodd">
          <path d="M843 534V312A35.5 35.5 0 0 1 914 312V376C963 327 1073 359 1073 459C1073 560 975 601 910 546C899 582 843 574 843 534ZM913 460C913 526 1003 523 1003 458C1003 394 913 395 913 460Z" />
          <path d="M1156 479C1162 516 1208 525 1243 500C1276 475 1306 516 1273 544C1254 561 1224 570 1197 570C1047 570 1052 354 1191 354C1255 354 1293 402 1293 450Q1293 479 1263 479ZM1154 437H1230C1224 394 1164 395 1154 437Z" />
          <path d="M1309 535V390C1309 349 1364 343 1372 376C1412 330 1504 356 1504 437V535C1504 580 1435 580 1435 535V449C1435 407 1378 409 1378 449V535C1378 580 1309 580 1309 535Z" />
          <path d="M1528 535V391C1528 352 1577 346 1591 378C1620 336 1692 354 1671 403C1656 440 1597 396 1597 459V535C1597 580 1528 580 1528 535Z" />
          <rect x="1688" y="358" width="75" height="211" rx="37.5" />
          <circle cx="1725.5" cy="313.5" r="37.5" fill="var(--accent)" />
        </g>
      </svg>
      <span className="brand-tag">Factory</span>
    </div>
  );
}
