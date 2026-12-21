function validateBirthDate(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('Tanggal lahir tidak valid. Gunakan format YYYY-MM-DD.');
  const d = new Date(v + 'T00:00:00');
  const age = (Date.now() - d.getTime()) / (365.25 * 24 * 3600 * 1000);
  if (isNaN(d) || d.getFullYear() !== Number(v.slice(0,4)) || d.getMonth()+1 !== Number(v.slice(5,7)) || d.getDate() !== Number(v.slice(8,10)) || age < 5 || age > 120) {
    throw new Error('Tanggal lahir tidak valid.');
  }
  return v;
}
module.exports = { validateBirthDate };
