// Stand-in for a PDF whose objects expand without bound while being decoded.
const chunks = []
for (;;) {
  chunks.push(new Array(1_000_000).fill(chunks.length))
}
