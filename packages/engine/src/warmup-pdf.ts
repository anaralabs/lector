// A one-point rectangle. Keep the xref byte offsets and 20-byte entries intact.
export const WARMUP_PDF = new TextEncoder().encode(`%PDF-1.4
1 0 obj
<</Type/Catalog/Pages 2 0 R>>
endobj
2 0 obj
<</Type/Pages/Count 1/Kids[3 0 R]>>
endobj
3 0 obj
<</Type/Page/Parent 2 0 R/MediaBox[0 0 64 64]/Resources<<>>/Contents 4 0 R>>
endobj
4 0 obj
<</Length 13>>
stream
0 0 1 1 re f
endstream
endobj
xref
0 5
0000000000 65535 f\r
0000000009 00000 n\r
0000000054 00000 n\r
0000000105 00000 n\r
0000000197 00000 n\r
trailer
<</Size 5/Root 1 0 R>>
startxref
257
%%EOF
`);
