// Last middleware on the API: turns errors thrown before or inside a route into JSON the app can show.
// Without it Express answers with an HTML page and a 500 for a file that's simply too big.
function apiErrors(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'This file is larger than 10 MB. Split it into smaller files and upload them one at a time.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'This is too large to save (10 MB at most).' });
  if (err.name === 'MulterError') return res.status(400).json({ error: `Upload failed: ${err.message}` });
  const status = err.status || err.statusCode;
  if (status >= 400 && status < 500) return res.status(status).json({ error: err.message });
  console.error('[exo-mail] unexpected API error:', err);
  res.status(500).json({ error: 'Something went wrong on the server. Try again.' });
}

module.exports = { apiErrors };
