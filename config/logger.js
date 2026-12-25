// Modul logger untuk aplikasi
const winston = require('winston');
const path = require('path');
const fs = require('fs');

// Buat direktori logs jika belum ada
const logsDir = path.join(process.cwd(), 'logs');
if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
}

// Redaksi secret di semua pesan log (file + console): nilai password/token/
// api key/secret/community/kode voucher tidak pernah tertulis plaintext,
// termasuk bila pemanggil menanam JSON args/settings/session.
// Kunci sensitif dengan pemisah underscore/hyphen/camelCase di mana
// pun posisinya: user_password, wifi-password, accessToken,
// x-api-token, session_id, otp_code, pin-2, set-cookie, dst.
// Segmen pin/otp/session/cookie wajib utuh (shipping/pinjaman aman).
const SENSITIVE_SEGMENT = '(?:password|passwd|pwd|secret|token|api[-_]?key|private[-_]?key|community|authorization|cookie|session|otp|pin|voucher[-_]?code|activation[-_]?serial)';
const SENSITIVE_CAMEL = '(?:Password|Passwd|Secret|Token|ApiKey|PrivateKey|Community|Authorization|Cookie|Session)';
const SENSITIVE_LOG_KEY = '(?:' +
  '(?:[A-Za-z0-9]+[-_])*' + SENSITIVE_SEGMENT + '(?:[-_][A-Za-z0-9]+)*' +
  '|[A-Za-z0-9]*' + SENSITIVE_CAMEL + '[A-Za-z0-9]*' +
  '|(?:otp|pin)(?:Code|Value|Id|ID|Number|Hash|Text)[A-Za-z0-9]*' +
  ')';
function redactLogText(value) {
    let text = String(value ?? '');
    // Bearer/Basic <token> DULU: kalau aturan key=nilai jalan
    // lebih dulu, kata "Bearer" tertelan sebagai nilai dan token
    // sesudahnya tertinggal terang.
    // Bearer/Basic <token>
    text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 ••••••');
    // Header cookie utuh (nilai ber-; tidak boleh tersisa sebagian).
    text = text.replace(/\b(set-cookie|cookie)(\s*[:=]\s*)[^\r\n]+/gi, '$1$2••••••');
    // Objek session/cookie utuh dalam JSON dump.
    text = text.replace(new RegExp('(["\']?' + SENSITIVE_LOG_KEY + '["\']?\\s*[:=]\\s*)\\{[^}]*\\}', 'gi'), '$1••••••');
    // JSON: "user_password":"nilai ber spasi" / 'access-token': 'nilai'
    text = text.replace(new RegExp('(["\']' + SENSITIVE_LOG_KEY + '["\']\\s*:\\s*)(["\'])(?:(?!\\2).)*\\2', 'gi'), '$1$2••••••$2');
    // key="nilai ber spasi" / key: 'nilai ber spasi'
    text = text.replace(new RegExp('\\b(' + SENSITIVE_LOG_KEY + ')(\\s*[:=]\\s*)(["\'])(?:(?!\\3).)*\\3', 'gi'), '$1$2$3••••••$3');
    // key=nilai / key: nilai (tanpa spasi di nilai)
    text = text.replace(new RegExp('\\b(' + SENSITIVE_LOG_KEY + ')(\\s*[:=]\\s*)([^\\s,;\'"\\]}&]+)', 'gi'), '$1$2••••••');
    // OTP/PIN berdiri sendiri: "OTP 123456", "kode PIN: 1234".
    text = text.replace(/\b(otp|pin)(\s*(?:[:=]\s*|\s+))(\d{3,})\b/gi, '$1$2••••••');
    return text;
}
// Format untuk log
const logFormat = winston.format.printf(({ level, message, timestamp }) => {
    return `${timestamp} ${level}: ${redactLogText(message)}`;
});

// Konfigurasi logger
const logger = winston.createLogger({
    level: process.env.LOG_LEVEL || 'info',
    exitOnError: false,  // Jangan exit saat uncaught exception (e.g. koneksi MikroTik gagal)
    format: winston.format.combine(
        winston.format.timestamp({
            format: 'YYYY-MM-DD HH:mm:ss'
        }),
        logFormat
    ),
    transports: [
        // Log ke file
        new winston.transports.File({ 
            filename: path.join(logsDir, 'error.log'), maxsize: 5*1024*1024, maxFiles: 5,
            level: 'error' 
        }),
        new winston.transports.File({ 
            filename: path.join(logsDir, 'combined.log'), maxsize: 5*1024*1024, maxFiles: 5 
        }),
        // Log ke console
        new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.timestamp({
                    format: 'YYYY-MM-DD HH:mm:ss'
                }),
                logFormat
            )
        })
    ],
    exceptionHandlers: [
        new winston.transports.File({ 
            filename: path.join(logsDir, 'exceptions.log'), maxsize: 5*1024*1024, maxFiles: 5 
        }),
        new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.timestamp({
                    format: 'YYYY-MM-DD HH:mm:ss'
                }),
                logFormat
            )
        })
    ],
    rejectionHandlers: [
        new winston.transports.File({
            filename: path.join(logsDir, 'rejections.log'), maxsize: 5*1024*1024, maxFiles: 5
        })
    ]
});

module.exports = { logger, redactLogText };
