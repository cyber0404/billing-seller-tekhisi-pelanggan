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
const SENSITIVE_LOG_KEY = '(?:password|passwd|pppoe_?password|hotspot_?password|wifi_?password|secret|shared_?secret|token|access_?token|refresh_?token|api_?key|private_?key|server_?key|callback_?token|verify_?token|bot_?token|community|snmp_?community|authorization|voucher_?code|voucher_?password|activation_?serial)';
function redactLogText(value) {
    let text = String(value ?? '');
    // JSON: "password":"nilai" / 'password': 'nilai'
    text = text.replace(new RegExp('(["\']' + SENSITIVE_LOG_KEY + '["\']\\s*:\\s*)(["\'])(?:(?!\\2).)*\\2', 'gi'), '$1$2••••••$2');
    // key=nilai / key: nilai (tanpa spasi di nilai)
    text = text.replace(new RegExp('\\b(' + SENSITIVE_LOG_KEY + ')(\\s*[:=]\\s*)([^\\s,;\'"\\]}]+)', 'gi'), '$1$2••••••');
    // Bearer <token>
    text = text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer ••••••');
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
            filename: path.join(logsDir, 'rejections.log')
        })
    ]
});

module.exports = { logger, redactLogText };
