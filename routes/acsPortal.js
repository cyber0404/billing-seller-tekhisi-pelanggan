const express = require('express');
const router = express.Router();
const rawAxios = require('axios');
const db = require('../config/database');
const { getSetting, getSettings } = require('../config/settingsManager');
const sidebarMenuSvc = require('../services/sidebarMenuService');
const customerDevice = require('../services/customerDeviceService');
const mikrotikSvc = require('../services/mikrotikService');
const fs = require('fs');
const path = require('path');
const { createAxiosInstance, isBuiltinAcsEnabled } = require('../config/genieacs');
const { isLocalAcsUrl } = require('../utils/acsSources');
const { revokeStaleSessionRoles } = require('../utils/roleSession');
const techAudit32 = require('../utils/techAudit32Guard');

// Proxy axios untuk ACS bawaan: URL "local/..." hanya dilayani
// proxy bawaan bila use_builtin_acs aktif. Bawaan mati = ditolak
// jujur, tidak jatuh ke HTTP "local/..." dan tidak menghidupkan
// proxy lewat baris server mana pun (audit putaran 21).
function builtinLocalInstance(url) {
    const u = String(url || '');
    if (!(u === 'local' || u.startsWith('local/'))) return null;
    if (!isBuiltinAcsEnabled()) {
        throw new Error('ACS bawaan nonaktif; server local tidak dipakai. Aktifkan use_builtin_acs di Pengaturan atau gunakan ACS eksternal.');
    }
    return { instance: createAxiosInstance({ id: 'builtin', url: 'local' }), path: u.replace(/^local/, '') || '/' };
}
const axios = {
    get: async (url, config = {}) => {
        const local = builtinLocalInstance(url);
        if (local) return local.instance.get(local.path, config);
        return rawAxios.get(url, config);
    },
    post: async (url, data, config = {}) => {
        const local = builtinLocalInstance(url);
        if (local) return local.instance.post(local.path, data, config);
        return rawAxios.post(url, data, config);
    },
    delete: async (url, config = {}) => {
        const local = builtinLocalInstance(url);
        if (local) return local.instance.delete(local.path, config);
        return rawAxios.delete(url, config);
    },
    put: async (url, data, config = {}) => {
        const local = builtinLocalInstance(url);
        if (local) return local.instance.put(local.path, data, config);
        return rawAxios.put(url, data, config);
    }
};

// Helper for DB queries (using better-sqlite3)
function getACSServers(id = null) {
    const builtinServer = isBuiltinAcsEnabled() ? {
        id: 'builtin',
        name: 'Built-in ACS',
        url: 'local',
        location: 'Built-in TR-069 Server',
        status: 'active',
        device_count: (() => {
            try {
                return db.prepare('SELECT count(*) as count FROM acs_devices').get()?.count || 0;
            } catch (_) {
                return 0;
            }
        })()
    } : null;

    if (id === 'builtin') {
        return builtinServer ? [builtinServer] : [];
    }

    const legacyACS = getLegacyACS();
    // genieacs_url "local" bukan ACS eksternal dan tidak
    // menghidupkan bawaan.
    const legacyServer = (legacyACS.acs_url && !isLocalAcsUrl(legacyACS.acs_url)) ? {
        id: 'legacy',
        name: 'ACS Eksternal (NBI)',
        url: legacyACS.acs_url,
        location: 'ACS eksternal dari Pengaturan Billing',
        device_count: null,
        username: legacyACS.acs_user, 
        password: legacyACS.acs_pass 
    } : null;

    if (id === 'legacy') return legacyServer ? [legacyServer] : [];

    let query = 'SELECT * FROM genieacs_servers';
    let params = [];
    if (id && id !== 'all') {
        query += ' WHERE id = ?';
        params.push(id);
        const row = db.prepare(query).get(params);
        if (!row) return [];
        // Baris "local" = ACS bawaan: mati = tidak ada (aksi
        // ditolak), aktif = entri builtin kanonis.
        if (isLocalAcsUrl(row.url)) return builtinServer ? [builtinServer] : [];
        return [row];
    }
    
    const rows = db.prepare(query).all(params);
    const allServers = [];
    const seenUrls = new Set();
    // Server yang sama terdaftar sebagai legacy + baris DB (URL sama)
    // hanya diambil sekali, kalau tidak perangkat terhitung dobel dan
    // total Monitoring ACS tidak selaras dengan dashboard/NOC.
    for (const srv of [builtinServer, legacyServer, ...rows]) {
        if (!srv) continue;
        // Baris DB "local" tidak tampil sebagai server tersendiri:
        // bawaan mati tidak dipakai, bawaan aktif terwakili builtin.
        if (srv.id !== 'builtin' && isLocalAcsUrl(srv.url)) continue;
        const key = String(srv.url || '').trim().replace(/\/+$/, '').toLowerCase();
        if (!key || seenUrls.has(key)) continue;
        seenUrls.add(key);
        allServers.push(srv);
    }
    return allServers;
}

function getLegacyACS() {
    return {
        acs_url: getSetting('genieacs_url', '') || process.env.GENIEACS_URL || '',
        acs_user: getSetting('genieacs_username', '') || process.env.GENIEACS_USERNAME || '',
        acs_pass: getSetting('genieacs_password', '') || process.env.GENIEACS_PASSWORD || '',
        acs_vparams: '', // Default empty for now
        acs_path_pppoe: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
        acs_path_ip: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress'
    };
}

function getAxiosConfig(server) {
    const config = {
        timeout: 15000,
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json'
        }
    };
    if (server.username && server.password) {
        config.auth = {
            username: server.username,
            password: server.password
        };
    }
    return config;
}

// Helper to normalize URL
function normalizeUrl(url) {
    if (!url) return '';
    return url.endsWith('/') ? url.slice(0, -1) : url;
}

function toBool(value) {
    return value === true || value === 'true' || value === 'on' || value === 1 || value === '1';
}

function normalizeSelectionArray(value) {
    const items = Array.isArray(value) ? value : (value ? [value] : []);
    return Array.from(new Set(
        items.map(v => String(v || '').trim()).filter(Boolean)
    ));
}

function buildSingleParamTasks(parameterValues) {
    return (parameterValues || [])
        .filter(pv => Array.isArray(pv) && pv.length >= 2 && pv[0])
        .map(pv => ({
            name: 'setParameterValues',
            payload: { parameterValues: [pv] }
        }));
}

function attachWorkflowMeta(taskSpec, workflowMeta) {
    if (!taskSpec || typeof taskSpec !== 'object') return taskSpec;
    const meta = workflowMeta && typeof workflowMeta === 'object' ? workflowMeta : {};
    const next = { ...taskSpec };
    if (next.payload && typeof next.payload === 'object' && !Array.isArray(next.payload)) {
        next.payload = { ...next.payload };
    }

    if (meta.workflowId) {
        next.workflowId = meta.workflowId;
        if (next.payload) next.payload.workflowId = meta.workflowId;
    }
    if (meta.workflowType) {
        next.workflowType = meta.workflowType;
        if (next.payload) next.payload.workflowType = meta.workflowType;
    }
    if (meta.workflowLabel) {
        next.workflowLabel = meta.workflowLabel;
        if (next.payload) next.payload.workflowLabel = meta.workflowLabel;
    }
    if (Array.isArray(next.followup)) {
        next.followup = next.followup.map(item => attachWorkflowMeta(item, meta));
    }
    if (next.payload && Array.isArray(next.payload.followup)) {
        next.payload.followup = next.payload.followup.map(item => attachWorkflowMeta(item, meta));
    }
    return next;
}

function describeAddWanTask(task) {
    const name = String(task?.name || '').trim();
    const payload = task && task.payload && typeof task.payload === 'object' ? task.payload : {};

    if (name === 'addObject') {
        const objectName = String(payload.objectName || payload.object || '');
        if (/WANConnectionDevice\.\{\{wanDeviceInstance\}\}\.(WANPPPConnection|WANIPConnection)/.test(objectName)) {
            return 'Membuat koneksi WAN';
        }
        if (objectName.includes('WANConnectionDevice')) {
            return 'Membuat slot WAN';
        }
    }

    if (name === 'setParameterValues') {
        const firstParam = Array.isArray(payload.parameterValues) && payload.parameterValues[0]
            ? String(payload.parameterValues[0][0] || '')
            : '';
        if (firstParam.includes('DHCPServerEnable')) return 'Mengatur DHCP LAN';
        if (firstParam.includes('WLANConfiguration')) return 'Mengatur Wi-Fi';
        if (/(VLAN|LANBind|SSIDBind)/.test(firstParam)) return 'Mengatur VLAN dan binding';
        if (/(ConnectionType|NATEnabled|Username|Password|Enable)/.test(firstParam)) return 'Mengatur koneksi WAN';
        return 'Menerapkan parameter WAN';
    }

    if (name === 'getParameterValues') return 'Verifikasi hasil provisioning';
    if (name === 'refreshObject') return 'Menyegarkan data perangkat';
    return name || 'Task ACS';
}

function buildTr069LanWlanBindings(lanPortsArray, wlanSsidsArray, options = {}) {
    const fullPaths = [];
    const lanShort = [];
    const wlanShort = [];

    for (const p of (lanPortsArray || [])) {
        const item = String(p || '').trim();
        if (item.startsWith('InternetGatewayDevice.')) {
            fullPaths.push(item);
            const m = item.match(/LANEthernetInterfaceConfig\.(\d+)/i);
            if (m) lanShort.push(`LAN${m[1]}`);
        } else {
            const num = item.replace(/\D/g, '');
            if (num) {
                fullPaths.push(`InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.${num}`);
                lanShort.push(`LAN${num}`);
            }
        }
    }

    for (const s of (wlanSsidsArray || [])) {
        const item = String(s || '').trim();
        if (item.startsWith('InternetGatewayDevice.')) {
            fullPaths.push(item);
            const m = item.match(/WLANConfiguration\.(\d+)/i);
            if (m) wlanShort.push(`SSID${m[1]}`);
        } else {
            const num = item.replace(/\D/g, '');
            if (num) {
                fullPaths.push(`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${num}`);
                wlanShort.push(`SSID${num}`);
            }
        }
    }

    // Khusus ZTE F670L: tambahkan WAN interface path ke interface binding jika tersedia
    if (options.wanInterfacePath) {
        fullPaths.push(options.wanInterfacePath);
    }

    const uniqueFullPaths = Array.from(new Set(fullPaths));
    return {
        fullPathsString: uniqueFullPaths.join(','),
        lanShortString: Array.from(new Set(lanShort)).join(','),
        wlanShortString: Array.from(new Set(wlanShort)).join(',')
    };
}

function buildBuiltinAddWanWorkflow({
    mode,
    parsedVlan,
    pppoeUser,
    pppoePass,
    dhcp,
    lanPorts,
    wlanSsids,
    configureWifi,
    wifiSsid24,
    wifiPass24,
    wifiSsid5,
    wifiPass5,
    wifiOpen24 = false,
    wifiOpen5 = false,
    manufacturer = '',
    model = '',
    wlanConfig,
    workflowMeta
}) {
    const isPppoe = mode === 'pppoe';
    const connectionType = isPppoe ? 'WANPPPConnection' : 'WANIPConnection';
    const baseConnPath = `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.{{wanDeviceInstance}}.${connectionType}.{{wanConnectionInstance}}`;
    const followup = [];

    const mfg = String(manufacturer || '').toLowerCase();
    const mdl = String(model || '').toLowerCase();
    const isFiberhome = mfg.includes('fiberhome') || mfg.includes('fh') || mdl.includes('an5506') || mdl.includes('hg6');
    const isF670L = mdl.includes('f670');

    // 1. ConnectionType & Enable (sesuai petunjuk menambahkan_wan.txt)
    // Mode Bridge: PPPoE_Bridged pada slot PPP, IP_Bridged pada slot IP
    // Mode PPPoE: IP_Routed (atau PPPoE_Routed untuk Fiberhome)
    const connMode = isPppoe ? (isFiberhome ? 'PPPoE_Routed' : 'IP_Routed') : (isPppoe ? 'PPPoE_Bridged' : 'IP_Bridged');
    const baseParamValues = [
        [`${baseConnPath}.Enable`, true, 'xsd:boolean'],
        [`${baseConnPath}.ConnectionType`, connMode, 'xsd:string']
    ];

    if (isPppoe) {
        baseParamValues.push(
            [`${baseConnPath}.NATEnabled`, true, 'xsd:boolean'],
            [`${baseConnPath}.Username`, pppoeUser, 'xsd:string'],
            [`${baseConnPath}.Password`, pppoePass, 'xsd:string']
        );
    } else {
        baseParamValues.push(
            [`${baseConnPath}.NATEnabled`, false, 'xsd:boolean']
        );
    }

    // 2. ServiceList (INTERNET / TR069,INTERNET sesuai petunjuk menambahkan_wan.txt)
    const serviceList = isPppoe ? (isFiberhome ? 'TR069,INTERNET' : 'INTERNET') : 'INTERNET';
    baseParamValues.push(
        [`${baseConnPath}.ServiceList`, serviceList, 'xsd:string']
    );

    followup.push(...buildSingleParamTasks(baseParamValues));

    // 3. Port & Interface Binding (Format Full TR-069 Path sesuai petunjuk menambahkan_wan.txt)
    const lanPortsArray = normalizeSelectionArray(lanPorts);
    const wlanSsidsArray = normalizeSelectionArray(wlanSsids);
    const bindings = buildTr069LanWlanBindings(lanPortsArray, wlanSsidsArray, {
        wanInterfacePath: isF670L ? baseConnPath : null
    });

    const vendorParamValues = [];

    // ServiceList vendor variants
    vendorParamValues.push(
        [`${baseConnPath}.X_CMCC_ServiceList`, serviceList, 'xsd:string'],
        [`${baseConnPath}.X_CT-COM_ServiceList`, serviceList, 'xsd:string'],
        [`${baseConnPath}.X_CU_ServiceList`, serviceList, 'xsd:string'],
        [`${baseConnPath}.X_BROADCOM_COM_ServiceList`, serviceList, 'xsd:string']
    );

    // Multi-vendor Interface Binding
    if (bindings.fullPathsString) {
        vendorParamValues.push(
            [`${baseConnPath}.X_CMCC_LanInterface`, bindings.fullPathsString, 'xsd:string'],
            [`${baseConnPath}.X_CT-COM_LanInterface`, bindings.fullPathsString, 'xsd:string'],
            [`${baseConnPath}.X_CU_LanInterface`, bindings.fullPathsString, 'xsd:string'],
            [`${baseConnPath}.X_BROADCOM_COM_Default_Bind`, bindings.fullPathsString, 'xsd:string']
        );
    }

    if (mfg.includes('huawei')) {
        vendorParamValues.push(
            [`${baseConnPath}.X_HW_VLAN`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_HW_VLANID`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_HW_VLANMark`, true, 'xsd:boolean'],
            [`${baseConnPath}.X_HW_WANMode`, isPppoe ? 'WAN_PPPOE' : 'WAN_BRIDGE', 'xsd:string']
        );
        if (bindings.lanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_HW_LANBind`, bindings.lanShortString, 'xsd:string']);
        }
        if (bindings.wlanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_HW_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
        }
    } else if (mfg.includes('zte') || mfg.includes('ciot') || mfg.includes('cmdc')) {
        vendorParamValues.push(
            [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_ZTE_VLAN`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_CMCC_VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_CMCC_VLANMode`, 1, 'xsd:unsignedInt']
        );
        if (bindings.lanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_ZTE_LANBind`, bindings.lanShortString, 'xsd:string']);
        }
        if (bindings.wlanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_ZTE_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
        }
    } else {
        vendorParamValues.push(
            [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt']
        );
    }

    followup.push(...buildSingleParamTasks(vendorParamValues));

    // 4. DHCP Server LAN
    followup.push({
        name: 'setParameterValues',
        payload: {
            parameterValues: [[
                'InternetGatewayDevice.LANDevice.1.LANHostConfigManagement.DHCPServerEnable',
                toBool(dhcp),
                'xsd:boolean'
            ]]
        }
    });

    const verifyNames = [
        `${baseConnPath}.Enable`,
        `${baseConnPath}.ConnectionType`,
        `${baseConnPath}.ExternalIPAddress`,
        `${baseConnPath}.Uptime`
    ];
    if (isPppoe) {
        verifyNames.push(`${baseConnPath}.Username`, `${baseConnPath}.NATEnabled`);
    }

    // 5. Wi-Fi (audit 32 #3): sandi kosong = keamanan lama
    // tidak disentuh (hanya SSID dikirim); BeaconType None
    // hanya bila WiFi terbuka dipilih eksplisit.
    const wifiBuilt = techAudit32.addWanWifiParamValues(wlanConfig, {
        configureWifi: toBool(configureWifi),
        wifiSsid24, wifiPass24, wifiOpen24,
        wifiSsid5, wifiPass5, wifiOpen5
    });
    const wifiParamValues = wifiBuilt.values;
    verifyNames.push(...wifiBuilt.verifyNames);
    followup.push(...buildSingleParamTasks(wifiParamValues));
    followup.push({
        name: 'getParameterValues',
        payload: {
            parameterNames: Array.from(new Set(verifyNames))
        }
    });

    return attachWorkflowMeta({
        name: 'addObject',
        objectName: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice',
        instanceVariable: 'wanDeviceInstance',
        followup: [{
            name: 'addObject',
            payload: {
                objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.{{wanDeviceInstance}}.${connectionType}`,
                instanceVariable: 'wanConnectionInstance',
                followup
            }
        }]
    }, workflowMeta);
}

// Helper to get nested value like genieacs.js
function getNestedValue(obj, path) {
    try {
        const parts = path.split('.');
        let current = obj;
        for (const part of parts) {
            if (!current) return null;
            current = current[part];
        }
        if (current && typeof current === 'object') {
            if ('_value' in current) {
                let val = current._value;
                while (val && typeof val === 'object' && '_value' in val) {
                    val = val._value;
                }
                return (typeof val === 'object' && val !== null) ? null : val;
            }
            // Node parameter GenieACS tanpa _value (misal {_object:false, _writable:true})
            return null;
        }
        return current;
    } catch (e) {
        return null;
    }
}

// Standard paths for RX Power
const RX_POWER_PATHS = [
    'VirtualParameters.RXPower',
    'VirtualParameters.RXpower',
    'VirtualParameters.rx_power',
    'VirtualParameters.redaman',
    'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANOAM.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_HW_OpticalSignal.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterfaceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_ZTE_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_ZTE_GponInterfaceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_ZTE_OpticalSignal.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_ZTE_OpticalSignal.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_FH_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CMCC_EponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CMCC_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CT-COM_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CU_WANEPONInterfaceConfig.OpticalTransceiver.RXPower',
    'Device.Optical.Interface.1.OpticalSignalLevel',
    'Device.XPON.Interface.1.Stats.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANDSLDiagnostics.FECOutput' // some devices
];

// PPPoE IP search keys matching user's template
const PPPOE_IP_KEYS = [
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.1.WANPPPConnection.2.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.5.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.*.WANPPPConnection.*.ExternalIPAddress',
    'Device.PPP.Interface.1.ExternalIPAddress',
    'Device.IP.Interface.1.IPv4Address.1.IPAddress'
];

// PPPoE Username search keys matching user's template
const PPPOE_USER_KEYS = [
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.1.WANPPPConnection.2.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.2.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.2.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.5.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.*.WANPPPConnection.*.Username',
    'Device.PPP.Interface.1.Username',
    'Device.PPP.Interface.2.Username',
    'Device.PPP.Interface.3.Username'
];

function getWildcardMatches(device, path) {
    const parts = path.split('.');
    const results = [];

    function recurse(current, index, currentPathParts) {
        if (current === undefined || current === null) return;
        
        if (index === parts.length) {
            let val = current;
            if (typeof current === 'object' && current !== null) {
                if ('_value' in current) {
                    val = current._value;
                    while (val && typeof val === 'object' && '_value' in val) {
                        val = val._value;
                    }
                } else if ('_object' in current || '_writable' in current) {
                    val = null;
                }
            }
            if (typeof val === 'object' && val !== null) {
                val = null;
            }
            results.push({
                path: currentPathParts.join('.'),
                value: val
            });
            return;
        }

        const part = parts[index];
        if (part === '*') {
            if (typeof current === 'object') {
                for (const key of Object.keys(current)) {
                    if (!key.startsWith('_')) {
                        recurse(current[key], index + 1, [...currentPathParts, key]);
                    }
                }
            }
        } else {
            if (typeof current === 'object') {
                const targetLower = part.toLowerCase();
                for (const key of Object.keys(current)) {
                    if (key.toLowerCase() === targetLower) {
                        recurse(current[key], index + 1, [...currentPathParts, key]);
                    }
                }
            }
        }
    }

    recurse(device, 0, []);
    return results;
}

function getDeviceParameterValue(device, keys, filterFn) {
    for (const key of keys) {
        const matches = getWildcardMatches(device, key);
        for (const match of matches) {
            let val = match.value;
            if (val === null || val === undefined) continue;
            if (typeof val === 'object') {
                if ('_value' in val) val = val._value;
                else continue;
            }
            if (val === null || val === undefined || typeof val === 'object') continue;

            if (filterFn) {
                if (filterFn(match.path, val, device)) {
                    return val;
                }
            } else if (val !== '') {
                return val;
            }
        }
    }
    return '';
}

function extractPppoeIp(d) {
    if (!d) return '-';
    // 1. Cek VirtualParameters dari GenieACS
    const vpKeys = [
        'VirtualParameters.pppoeIP',
        'VirtualParameters.pppIP',
        'VirtualParameters.WanIP',
        'VirtualParameters.IPTR069',
        'VirtualParameters.pppoe_ip'
    ];
    for (const k of vpKeys) {
        let val = getNestedValue(d, k);
        if (val && typeof val === 'object' && '_value' in val) val = val._value;
        if (typeof val === 'string' && val.trim() && val.trim() !== '-' && val.trim() !== '0.0.0.0' && val.trim() !== 'N/A') {
            return val.trim();
        }
    }

    // 2. Cek TR-069 tree parameters
    const rawIp = getDeviceParameterValue(d, PPPOE_IP_KEYS, (matchedPath, value, device) => {
        if (!value || typeof value !== 'string' || value === '0.0.0.0' || value === '-') return false;
        
        if (matchedPath.includes('WANPPPConnection.')) {
            const connectionTypePath = matchedPath.replace('ExternalIPAddress', 'ConnectionType');
            const connTypeMatches = getWildcardMatches(device, connectionTypePath);
            if (connTypeMatches.length > 0 && connTypeMatches[0].value === 'bridge') {
                return false;
            }
        }
        return true;
    });
    
    let ip = rawIp;
    if (ip && typeof ip === 'object' && '_value' in ip) ip = ip._value;
    if (typeof ip === 'string' && ip.trim() && ip.trim() !== '-' && ip.trim() !== '0.0.0.0') {
        return ip.trim();
    }
    if (typeof d._ip === 'string' && d._ip.trim() && d._ip.trim() !== '-' && d._ip.trim() !== '0.0.0.0') {
        return d._ip.trim();
    }
    return '-';
}

function extractPppoeUser(d) {
    if (!d) return '-';
    // 1. Cek VirtualParameters dari GenieACS
    const vpKeys = [
        'VirtualParameters.pppoeUsername2',
        'VirtualParameters.pppoeUsername',
        'VirtualParameters.pppUsername',
        'VirtualParameters.PPPoEUser',
        'VirtualParameters.pppoe_username',
        'VirtualParameters.username'
    ];
    for (const k of vpKeys) {
        let val = getNestedValue(d, k);
        if (val && typeof val === 'object' && '_value' in val) val = val._value;
        if (typeof val === 'string' && val.trim() && val.trim() !== '-' && val.trim() !== 'N/A') {
            return val.trim();
        }
    }

    // 2. Cek TR-069 tree parameters
    const rawUser = getDeviceParameterValue(d, PPPOE_USER_KEYS, (matchedPath, value, device) => {
        if (!value || typeof value !== 'string' || value === '-') return false;
        
        if (matchedPath.includes('WANPPPConnection.')) {
            const connectionTypePath = matchedPath.replace('Username', 'ConnectionType');
            const connTypeMatches = getWildcardMatches(device, connectionTypePath);
            if (connTypeMatches.length > 0 && connTypeMatches[0].value === 'PPPoE_Bridged') {
                return false;
            }
        }
        return true;
    });

    let user = rawUser;
    if (user && typeof user === 'object' && '_value' in user) user = user._value;
    if (typeof user === 'string' && user.trim() && user.trim() !== '-' && user.trim() !== 'undefined' && user.trim() !== 'null') {
        return user.trim();
    }
    return '-';
}

function formatUptime(seconds) {
    // 0/kosong = belum terbaca dari modem, bukan baru menyala 0 hari.
    if (!seconds || seconds === 'N/A' || seconds === '-' || String(seconds).trim() === '0') return 'belum terbaca';
    if (typeof seconds === 'string' && (seconds.includes('d') || seconds.includes(':')) && isNaN(seconds)) {
        return seconds;
    }
    const totalSecs = parseInt(seconds, 10);
    if (isNaN(totalSecs)) return seconds || '-';
    const days = Math.floor(totalSecs / 86400);
    const rem = totalSecs % 86400;
    let hrs = Math.floor(rem / 3600);
    if (hrs < 10) hrs = "0" + hrs;
    const rem2 = rem % 3600;
    let mins = Math.floor(rem2 / 60);
    if (mins < 10) mins = "0" + mins;
    let secs = rem2 % 60;
    if (secs < 10) secs = "0" + secs;
    return days + "d " + hrs + ":" + mins + ":" + secs;
}

const PPPOE_UPTIME_KEYS = [
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Uptime',
    'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.1.WANPPPConnection.2.Uptime',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Uptime',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Uptime',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.Uptime',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.Uptime',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.5.WANPPPConnection.1.Uptime',
    'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.*.WANPPPConnection.*.Uptime',
    'Device.PPP.Interface.1.UpTime'
];

function extractPppoeUptime(d) {
    const vpVal = getNestedValue(d, 'VirtualParameters.getpppuptime') ||
                  getNestedValue(d, 'VirtualParameters.uptimeDevice');
    if (vpVal && typeof vpVal === 'string' && vpVal.trim() && vpVal !== '-') return vpVal.trim();

    let uptimeVal = getDeviceParameterValue(d, PPPOE_UPTIME_KEYS, (matchedPath, value, device) => {
        if (value === undefined || value === null || value === '' || value === '-') return false;
        
        if (matchedPath.toLowerCase().includes('wanpppconnection')) {
            const connTypePath = matchedPath.substring(0, matchedPath.toLowerCase().lastIndexOf('.uptime')) + '.ConnectionType';
            const connTypeMatches = getWildcardMatches(device, connTypePath);
            if (connTypeMatches.length > 0 && connTypeMatches[0].value === 'PPPoE_Bridged') {
                return false;
            }
        }
        return true;
    });

    if (!uptimeVal || uptimeVal === '-') {
        const UPTIME_PATHS = [
            'VirtualParameters.getdeviceuptime',
            'InternetGatewayDevice.DeviceInfo.UpTime',
            'Device.DeviceInfo.UpTime'
        ];
        for (const path of UPTIME_PATHS) {
            const val = getNestedValue(d, path);
            if (val && val !== '-' && val !== '') {
                uptimeVal = val;
                break;
            }
        }
    }

    if (uptimeVal) {
        return formatUptime(uptimeVal);
    }
    return '-';
}

function formatRxPower(val) {
    if (val === undefined || val === null || val === '-' || val === '' || val === 'N/A') return '-';
    const raw = parseFloat(val);
    if (isNaN(raw)) return String(val);
    if (raw === 0 || raw >= 65535) return 'LOS';
    // Format dBm langsung (misal: -17.08 s/d -49.99)
    if (raw < 0 && raw > -50) {
        return raw.toFixed(2);
    }
    // Format 0.01 dBm (misal: -2240 -> -22.40 dBm)
    if (raw <= -50) {
        return (raw / 100).toFixed(2);
    }
    // Format CTC EPON/GPON standar 0.1 uW (misal ZTE/CIOT/Fiberhome/Huawei: 59 -> -22.29 dBm)
    if (raw > 0) {
        const dbm = 30 + (Math.log10(raw * 1e-7) * 10);
        return (Math.round(dbm * 100) / 100).toFixed(2);
    }
    return String(raw);
}

function extractRxPower(d) {
    // 1. Cek VirtualParameters GenieACS terlebih dahulu (hasil kalkulasi optimal dari server)
    const vpKeys = ['VirtualParameters.RXPower', 'VirtualParameters.redaman', 'VirtualParameters.rx_power', 'VirtualParameters.RxPower'];
    for (const k of vpKeys) {
        const val = getNestedValue(d, k);
        if (val !== undefined && val !== null && val !== '' && val !== '-' && val !== 'N/A') {
            return formatRxPower(val);
        }
    }

    // 2. Cek standard TR-069 paths
    for (const path of RX_POWER_PATHS) {
        const val = getNestedValue(d, path);
        if (val !== undefined && val !== null && val !== '' && val !== '-' && val !== 'N/A') {
            return formatRxPower(val);
        }
    }

    // 3. Fallback scan: cari properti apapun yang mengandung nama RXPower
    const matches = getWildcardMatches(d, 'InternetGatewayDevice.WANDevice.*.*.*');
    for (const m of matches) {
        if (m.path && m.path.toLowerCase().includes('rxpower') && m.value !== undefined && m.value !== null && m.value !== '') {
            return formatRxPower(m.value);
        }
    }

    return '-';
}

function extractSsid(d) {
    // 1. Cek VirtualParameters
    const vpVal = getNestedValue(d, 'VirtualParameters.WlanSSID');
    if (vpVal !== undefined && vpVal !== null) {
        const str = (typeof vpVal === 'object' ? (vpVal._value ?? '') : vpVal).toString().trim();
        if (str && str !== '-' && str !== '[object Object]') return str;
    }

    // 2. Cek TR-069
    const SSID_PATHS = [
        'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID',
        'Device.WiFi.SSID.1.SSID'
    ];
    for (const path of SSID_PATHS) {
        const val = getNestedValue(d, path);
        if (val !== undefined && val !== null) {
            let str = '';
            if (typeof val === 'object') {
                if (val._value !== undefined && val._value !== null) {
                    str = String(val._value).trim();
                }
            } else {
                str = String(val).trim();
            }
            if (str && str !== '-' && str !== '' && str !== '[object Object]') return str;
        }
    }
    return '-';
}

function extractWlanPassword(d) {
    const vpVal = getNestedValue(d, 'VirtualParameters.WlanPassword');
    if (vpVal !== undefined && vpVal !== null) {
        const str = (typeof vpVal === 'object' ? (vpVal._value ?? '') : vpVal).toString().trim();
        if (str && str !== '-' && str !== '[object Object]') return str;
    }

    const passKeys = [
        'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase',
        'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase',
        'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey',
        'Device.WiFi.AccessPoint.1.Security.KeyPassphrase',
        'Device.WiFi.AccessPoint.1.Security.PreSharedKey'
    ];
    for (const path of passKeys) {
        const val = getNestedValue(d, path);
        if (val !== undefined && val !== null) {
            let str = '';
            if (typeof val === 'object') {
                if (val._value !== undefined && val._value !== null) {
                    str = String(val._value).trim();
                }
            } else {
                str = String(val).trim();
            }
            if (str && str !== '-' && str !== '' && str !== '[object Object]') return str;
        }
    }
    return '-';
}

function extractConnectedClients(d) {
    const val = getNestedValue(d, 'VirtualParameters.activedevices') ??
                getNestedValue(d, 'VirtualParameters.userconnected') ??
                getNestedValue(d, 'VirtualParameters.getAssociation') ??
                getNestedValue(d, 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations');
    if (val !== undefined && val !== null && val !== '') {
        const count = parseInt(val, 10);
        return isNaN(count) ? null : count;
    }
    return null;
}

function extractSoftwareVersion(d) {
    const vpVal = getNestedValue(d, 'VirtualParameters.softwareVersion');
    if (vpVal && typeof vpVal === 'string' && vpVal.trim()) return vpVal.trim();

    const SW_PATHS = [
        'InternetGatewayDevice.DeviceInfo.SoftwareVersion',
        'Device.DeviceInfo.SoftwareVersion'
    ];
    for (const path of SW_PATHS) {
        const val = getNestedValue(d, path);
        if (val && val !== '-' && val !== '') return val;
    }
    return '-';
}

function extractUptime(d) {
    const UPTIME_PATHS = [
        'VirtualParameters.getpppuptime',
        'VirtualParameters.uptimeDevice',
        'VirtualParameters.getdeviceuptime',
        'VirtualParameters.uptime',
        'InternetGatewayDevice.DeviceInfo.UpTime',
        'Device.DeviceInfo.UpTime'
    ];
    for (const path of UPTIME_PATHS) {
        const val = getNestedValue(d, path);
        if (val && val !== '-' && val !== '') {
            if (typeof val === 'string' && (val.includes('d') || val.includes(':')) && isNaN(val)) {
                return val;
            }
            const totalSecs = parseInt(val, 10);
            if (isNaN(totalSecs)) return val;
            if (totalSecs <= 0) continue; // 0 = belum terbaca, coba jalur berikutnya
            const days = Math.floor(totalSecs / 86400);
            const rem = totalSecs % 86400;
            
            let hrs = Math.floor(rem / 3600);
            if (hrs < 10) hrs = "0" + hrs;
            
            const rem2 = rem % 3600;
            let mins = Math.floor(rem2 / 60);
            if (mins < 10) mins = "0" + mins;
            
            let secs = rem2 % 60;
            if (secs < 10) secs = "0" + secs;
            
            return days + "d " + hrs + ":" + mins + ":" + secs;
        }
    }
    return 'belum terbaca';
}

// Middleware: Require Admin Session
const requireAdmin = (req, res, next) => {
    revokeStaleSessionRoles(req.session, ['admin']);
    if (req.session && req.session.isAdmin) {
        return next();
    }
    res.status(403).json({ success: false, message: 'Forbidden' });
};

const requireAdminSession = (req, res, next) => {
    revokeStaleSessionRoles(req.session, ['admin']);
    if (req.session && req.session.isAdmin) {
        return next();
    }
    res.redirect('/admin/login');
};

function company() { return getSetting('company_header', 'GobesNet'); }

function requireSidebarMenuAccess(menuKey) {
    return (req, res, next) => {
        const access = sidebarMenuSvc.evaluateMenuAccess(menuKey, req.session);
        if (access.allowed) return next();

        if (access.reason === 'hidden') {
            req.session._msg = { type: 'error', text: `Menu "${access.menu.labelDefault}" sedang disembunyikan dari sidebar.` };
            return res.redirect('/admin');
        }

        if (access.reason === 'locked') {
            req.session._msg = { type: 'error', text: `Menu "${access.menu.labelDefault}" terkunci. Hubungi ${sidebarMenuSvc.getFeatureContactPhone()} untuk aktivasi lifetime Rp250.000 verifikasi manual.` };
            return res.redirect('/admin/sidebar-settings');
        }

        req.session._msg = { type: 'error', text: 'Anda tidak memiliki akses ke menu ini.' };
        return res.redirect('/admin');
    };
}

router.use((req, res, next) => {
    res.locals.session = req.session;
    res.locals.sidebarSections = sidebarMenuSvc.getSidebarSections(req.session);
    res.locals.sidebarBottomNavItems = sidebarMenuSvc.getBottomNavItems(req.session);
    res.locals.settings = getSettings();
    // Audit35 integrasi: banner maintenance sidebar admin;
    // hanya sesi admin/kasir (route sesudah ini requireAdmin).
    const _maint35 = (req.session?.isAdmin || req.session?.isCashier)
      ? require('../services/moneyAudit35Service').publicMaintenanceState(db)
      : { active: false };
    res.locals.maintenance = _maint35;
    res.locals.moneyMaintenance = _maint35;
    res.locals.company = company();
    next();
});

router.use(requireAdminSession, requireSidebarMenuAccess('acs_pro'));

async function getLANHosts(deviceId, serverConfig) {
    try {
        const baseUrl = normalizeUrl(serverConfig.url);
        const [hostsResponse, wifiResponse] = await Promise.all([
            axios.get(`${baseUrl}/devices/`, {
                ...getAxiosConfig(serverConfig),
                params: {
                    query: JSON.stringify({ _id: deviceId }),
                    projection: 'InternetGatewayDevice.LANDevice.1.Hosts'
                }
            }).catch(() => ({ data: [] })),
            axios.get(`${baseUrl}/devices/`, {
                ...getAxiosConfig(serverConfig),
                params: {
                    query: JSON.stringify({ _id: deviceId }),
                    projection: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.AssociatedDevice,InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.AssociatedDevice'
                }
            }).catch(() => ({ data: [] }))
        ]);

        const device = Array.isArray(hostsResponse.data) && hostsResponse.data.length > 0 ? hostsResponse.data[0] : null;
        if (!device) return [];

        const hostsData = device.InternetGatewayDevice?.LANDevice?.['1']?.Hosts;
        if (!hostsData) return [];

        let hostArray = [];
        if (hostsData.Host) {
            if (Array.isArray(hostsData.Host)) {
                hostArray = hostsData.Host;
            } else if (typeof hostsData.Host === 'object') {
                hostArray = Object.values(hostsData.Host).filter(v => v && typeof v === 'object');
            }
        }

        const wifiRssiMap = new Map();
        const wifiDevice = Array.isArray(wifiResponse.data) && wifiResponse.data.length > 0 ? wifiResponse.data[0] : null;
        if (wifiDevice) {
            const wlanConfig = wifiDevice.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration;
            if (wlanConfig) {
                for (const bandKey of ['1', '5']) {
                    const band = wlanConfig[bandKey];
                    if (!band || !band.AssociatedDevice) continue;

                    let devArray = [];
                    if (Array.isArray(band.AssociatedDevice)) {
                        devArray = band.AssociatedDevice;
                    } else if (typeof band.AssociatedDevice === 'object') {
                        devArray = Object.values(band.AssociatedDevice).filter(v => v && typeof v === 'object');
                    }

                    const bandLabel = bandKey === '5' ? '5GHz' : '2.4GHz';
                    devArray.forEach(dev => {
                        const mac = dev.AssociatedDeviceMACAddress?._value || dev.MACAddress?._value || null;
                        const rssi = dev.X_HW_RSSI?._value || dev.SignalStrength?._value || null;
                        const rate = dev.LastDataTransmitRate?._value || dev.X_HW_TxRate?._value || null;

                        if (mac) {
                            wifiRssiMap.set(mac.toString().toLowerCase(), {
                                rssi: rssi !== null ? parseInt(rssi) : null,
                                rate: rate,
                                band: bandLabel
                            });
                        }
                    });
                }
            }
        }

        return hostArray.map((host, index) => {
            const getHostVal = (key) => {
                const val = host[key];
                if (val && typeof val === 'object' && '_value' in val) return val._value;
                return val;
            };

            const mac = getHostVal('MACAddress') || '-';
            const ip = getHostVal('IPAddress') || '-';
            const hostname = getHostVal('HostName') || 'Unknown';
            const activeRaw = getHostVal('Active');
            const interfaceType = getHostVal('InterfaceType') || '';
            const layer2Interface = getHostVal('Layer2Interface') || '';
            
            let bytesReceived = 0;
            let bytesSent = 0;
            const stats = host['X_HW_Stats'];
            if (stats && typeof stats === 'object') {
                bytesReceived = parseInt(stats.BytesReceived?._value || stats.BytesReceived || 0);
                bytesSent = parseInt(stats.BytesSent?._value || stats.BytesSent || 0);
            }

            const l2Str = layer2Interface.toString().toLowerCase();
            const isWiFi = interfaceType.toString().toLowerCase().includes('802.11') || l2Str.includes('wlan') || l2Str.includes('wifi');
            
            let finalRssi = null;
            let band = l2Str.includes('5') ? '5GHz' : '2.4GHz';
            const macLower = mac.toString().toLowerCase();

            if (isWiFi && wifiRssiMap.has(macLower)) {
                const wifiInfo = wifiRssiMap.get(macLower);
                finalRssi = wifiInfo.rssi;
                band = wifiInfo.band;
            }

            return {
                index: index + 1,
                mac, ip, hostname,
                active: activeRaw === true || activeRaw === 'true' || activeRaw === 1,
                isWiFi, band, rssi: finalRssi,
                bytesReceived, bytesSent
            };
        });
    } catch (err) {
        console.error(`[getLANHosts] Error:`, err.message);
        return [];
    }
}

// ============================================
// DEVICE FETCH HELPERS
// ============================================

const ACS_DEVICE_PROJECTION = [
    '_id',
    '_lastInform',
    '_ip',
    '_tags',
    '_deviceId._Manufacturer',
    '_deviceId._ProductClass',
    '_deviceId._SerialNumber',
    'VirtualParameters',
    'InternetGatewayDevice.WANDevice',
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1',
    'InternetGatewayDevice.DeviceInfo.SoftwareVersion',
    'InternetGatewayDevice.DeviceInfo.UpTime',
    // Audit38 #1: MAC perangkat wajib ikut projection agar
    // mapping admin sama daftar teknisi/perintah.
    ...techAudit32.ACS_DEVICE_MAC_PATHS,
    'Device.WiFi.SSID.1',
    'Device.DeviceInfo.UpTime'
].join(',');

function mapAcsDeviceData(d, server, sessionsMap = new Map()) {
    let pppoeUser = extractPppoeUser(d);
    if (typeof pppoeUser !== 'string') {
        pppoeUser = (pppoeUser && typeof pppoeUser === 'object' && pppoeUser._value) ? String(pppoeUser._value).trim() : '-';
    }
    pppoeUser = String(pppoeUser || '-').trim();

    const rxPower = extractRxPower(d);
    const ip = extractPppoeIp(d);
    const ssid = extractSsid(d);
    const wlanPassword = extractWlanPassword(d);
    const uptime = extractUptime(d);
    const connectedClients = extractConnectedClients(d);
    const rawCustomerName = getNestedValue(d, 'VirtualParameters.CustomerName') || 
                            getNestedValue(d, 'VirtualParameters.customer_name') || 
                            '-';
    const customerName = (typeof rawCustomerName === 'string') ? rawCustomerName : (rawCustomerName && rawCustomerName._value ? String(rawCustomerName._value) : '-');

    const lastInform = d._lastInform;
    const isOnline = (lastInform && (Date.now() - new Date(lastInform).getTime() < 900000)) ||
                     (pppoeUser && pppoeUser !== '-' && pppoeUser !== 'N/A' && sessionsMap.has(pppoeUser.toLowerCase()));

    let tags = [];
    if (Array.isArray(d._tags)) tags = d._tags;
    else if (typeof d._tags === 'string' && d._tags.trim()) tags = [d._tags.trim()];

    return {
        id: String(d._id || ''),
        sn: String(d._deviceId?._SerialNumber || d._id || '-'),
        last_inform: lastInform,
        isOnline: Boolean(isOnline),
        manufacturer: String(d._deviceId?._Manufacturer || '-'),
        model: String(d._deviceId?._ProductClass || '-'),
        customer_name: customerName,
        customerName: customerName,
        rx_power: String(rxPower || '-'),
        pppoe_user: pppoeUser,
        pppoeUser: pppoeUser,
        ip: String(ip || '-'),
        pppoe_ip: String(ip || '-'),
        wlan_ssid: String(ssid || '-'),
        wlan_password: String(wlanPassword || '-'),
        connected_clients: connectedClients,
        uptime: String(uptime || '-'),
        tags: tags,
        mac_address: techAudit32.deviceMacAddress(d),
        mac_addresses: techAudit32.deviceMacAddresses(d),
        acs_server_name: server?.name || 'ACS',
        acs_server_id: server?.id || 'legacy'
    };
}

async function fetchDevicesFromACS(server, vParams = [], paths = {}, options = {}) {
    const { page = 1, limit = null, activeSessionsMap = null } = options;
    try {
        const baseUrl = normalizeUrl(server.url);
        const params = { projection: ACS_DEVICE_PROJECTION };
        if (limit !== null) {
            params.limit = limit + 1;
            params.skip = (page - 1) * limit;
        }

        const response = await axios.get(`${baseUrl}/devices`, {
            ...getAxiosConfig(server, 5000),
            params
        });

        if (!Array.isArray(response.data)) return { server, devices: [], hasMore: false };

        const hasMore = limit !== null && response.data.length > limit;
        const devicesData = hasMore ? response.data.slice(0, limit) : response.data;
        const sessionsMap = activeSessionsMap || (await mikrotikSvc.getActivePppoeSessionsMap().catch(() => new Map()));

        const devices = devicesData.map(d => mapAcsDeviceData(d, server, sessionsMap));
        return { server, devices, hasMore };
    } catch (err) {
        console.error(`[fetchDevicesFromACS] Error on ${server.name}:`, err.message);
        return { server, devices: [], hasMore: false, error: err.message };
    }
}

function enrichDevicesWithCustomerNames(devices) {
    if (!Array.isArray(devices) || devices.length === 0) return devices;

    let customers = [];
    try {
        customers = db.prepare(`
            SELECT id, name, genieacs_tag, pppoe_username, hotspot_username, mac_address, onu_sn
            FROM customers
        `).all();
    } catch (e) {
        // DB lama belum migrasi kolom serial: mapping tetap
        // jalan dengan identitas yang ada, tidak mati total.
        try {
            customers = db.prepare(`
                SELECT id, name, genieacs_tag, pppoe_username, hotspot_username, mac_address
                FROM customers
            `).all();
        } catch (e2) {
            console.error('[enrichDevicesWithCustomerNames] Error loading customers:', e2.message);
            return devices;
        }
    }

    // Audit37 integrasi: SATU definisi mapping dengan daftar/
    // perintah teknisi (techAudit32Guard.resolveDeviceCustomer).
    // Dulu admin ACS menebak berurutan PPPoE>tag>SSID>IP>hotspot,
    // duplikat ditimpa baris terakhir, dan byMac dibangun tapi
    // tidak pernah dipakai: pemilik tampil bisa beda dari yang
    // ditolak perintah teknisi, SSID/IP bersama menempel ke
    // pelanggan yang salah. Sekarang hanya identitas persis
    // PPPoE/tag/deviceId/serial/MAC utuh; lebih dari satu
    // pelanggan cocok = mapping belum cocok, nama tidak ditebak.
    return devices.map(d => {
        const resolved = techAudit32.resolveDeviceCustomer(customers, {
            pppoeUsername: d.pppoe_user || d.pppoeUser || d.pppoeUsername || '',
            tags: Array.isArray(d.tags) ? d.tags : [],
            deviceId: d.id || '',
            macAddresses: techAudit32.deviceMacAddresses(d),
            identities: [...techAudit32.devicePppoeUsernames(d),
                ...techAudit32.deviceSerialNumbers(d),
                d.sn || d.serialNumber || '']
        });
        if (resolved.customer) {
            const name = String(resolved.customer.name || '').trim() || '-';
            return { ...d, customer_name: name, customerName: name,
                customer_id: resolved.customer.id,
                mapping_status: 'cocok', mappingStatus: 'cocok' };
        }
        if (resolved.ambiguous) {
            return { ...d, customer_name: '-', customerName: '-',
                customer_id: null,
                mapping_status: 'mapping belum cocok',
                mappingStatus: 'mapping belum cocok' };
        }
        const vpName = (d.customer_name && d.customer_name !== '-')
            ? d.customer_name : '-';
        return { ...d, customer_name: vpName, customerName: vpName,
            customer_id: d.customer_id || null,
            mapping_status: 'belum terikat',
            mappingStatus: 'belum terikat' };
    });
}

// ============================================
// ROUTES
// ============================================

router.get('/', async (req, res) => {
    try {
        const searchQuery = String(req.query.q || '').trim() || null;
        const acsServers = getACSServers();
        const legacyACS = getLegacyACS();
        const activeSessionsMap = await mikrotikSvc.getActivePppoeSessionsMap().catch(() => new Map());
        
        const activeServers = acsServers.filter(srv =>
            !srv.status || String(srv.status).toLowerCase() === 'active');

        const selectedAcsId = req.query.acs || 'all';
        const targetServers = selectedAcsId && selectedAcsId !== 'all' ? activeServers.filter(s => String(s.id) === String(selectedAcsId)) : activeServers;

        let allDevices = [];
        if (targetServers.length > 0) {
            if (searchQuery) {
                // Search mode: query devices with search filter across all GenieACS VirtualParameters & identifiers
                const query = JSON.stringify({
                    $or: [
                        { '_id': { $regex: searchQuery, $options: 'i' } },
                        { '_deviceId._SerialNumber': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.pppoeUsername2': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.pppoeUsername': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.pppUsername': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.pppoeIP': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.pppIP': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.WlanSSID': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.CustomerName': { $regex: searchQuery, $options: 'i' } },
                        { 'VirtualParameters.customer_name': { $regex: searchQuery, $options: 'i' } },
                        { '_ip': { $regex: searchQuery, $options: 'i' } },
                        { '_tags': searchQuery }
                    ]
                });
                
                for (const server of targetServers) {
                    try {
                        const baseUrl = normalizeUrl(server.url);
                        const response = await axios.get(`${baseUrl}/devices`, {
                            ...getAxiosConfig(server, 5000),
                            params: { query, projection: ACS_DEVICE_PROJECTION }
                        });
                        
                        if (Array.isArray(response.data)) {
                            const devices = response.data.map(d => mapAcsDeviceData(d, server, activeSessionsMap));
                            allDevices = allDevices.concat(devices);
                        }
                    } catch (err) {
                        console.error(`Search error on server ${server.name}:`, err.message);
                    }
                }
            } else {
                // Normal mode: fetch all devices
                const results = await Promise.allSettled(targetServers.map(s => fetchDevicesFromACS(s, [], legacyACS, { activeSessionsMap })));
                results.forEach(r => { if (r.status === 'fulfilled') allDevices = allDevices.concat(r.value.devices); });
            }
        }

        // Kolom Modem tab ACS Servers: hitung perangkat yang benar
        // terbaca dari tiap server pada muatan ini (legacy/DB yang
        // device_count-nya kosong tidak tampil kosong/0 palsu).
        for (const srv of acsServers) {
            const fetched = targetServers.some(s => String(s.id) === String(srv.id));
            if (fetched) {
                srv.device_count = allDevices.filter(
                    d => String(d.acs_server_id) === String(srv.id)).length;
            } else if (srv.device_count === undefined) {
                srv.device_count = null;
            }
            if (!srv.location) srv.location = 'Belum diisi';
        }

        // Dedupe antar-server per serial (modem sama bisa ada di ACS
        // bawaan lama + ACS eksternal nyata): total harus selaras
        // dengan dashboard/NOC/briefing, bukan membengkak dobel.
        {
            const byKey = new Map();
            for (const d of allDevices) {
                const key = String(d.sn && d.sn !== '-' ? d.sn : d.id || '').trim().toLowerCase();
                if (!key) continue;
                const existing = byKey.get(key);
                const ms = Date.parse(d.last_inform || '') || 0;
                if (!existing || ms >= (Date.parse(existing.last_inform || '') || 0)) byKey.set(key, d);
            }
            allDevices = [...byKey.values()];
        }

        // Enrich devices with matching customer names from Billing DB
        allDevices = enrichDevicesWithCustomerNames(allDevices);

        if (searchQuery) {
            const qLower = searchQuery.toLowerCase();
            allDevices = allDevices.filter(d => 
                String(d.sn || '').toLowerCase().includes(qLower) ||
                String(d.id || '').toLowerCase().includes(qLower) ||
                String(d.customer_name || '').toLowerCase().includes(qLower) ||
                String(d.pppoe_user || '').toLowerCase().includes(qLower) ||
                String(d.ip || d.pppoe_ip || '').toLowerCase().includes(qLower) ||
                String(d.wlan_ssid || '').toLowerCase().includes(qLower) ||
                String(d.manufacturer || '').toLowerCase().includes(qLower) ||
                String(d.model || '').toLowerCase().includes(qLower)
            );
        }

        let pppoeProfiles = [];
        try {
            // Get routerId dari query parameter jika ada (untuk multi-router support)
            const selectedRouterId = req.query.router_id ? Number(req.query.router_id) : null;
            pppoeProfiles = await mikrotikSvc.getPppoeProfiles(selectedRouterId);
        } catch (e) {
            console.error('Failed to load PPPoE profiles from MikroTik:', e.message);
        }

        res.render('admin/acs', {
            user: req.session,
            devices: allDevices,
            acsServers,
            selectedAcsId,
            searchQuery,
            pppoeProfiles,
            currentPage: 'acs_pro'
        });
    } catch (err) {
        console.error('ACS page error:', err);
        res.render('admin/acs', { user: req.session, devices: [], acsServers: [], selectedAcsId: null, searchQuery: null, pppoeProfiles: [], currentPage: 'acs_pro' });
    }
});

router.get('/search', async (req, res) => {
    const params = new URLSearchParams();
    if (req.query.q) params.set('q', req.query.q);
    if (req.query.acs) params.set('acs', req.query.acs);
    if (req.query.router_id) params.set('router_id', req.query.router_id);
    const qs = params.toString();
    return res.redirect(`/admin/acs${qs ? '?' + qs : ''}`);
});

router.get('/device/:deviceId', async (req, res) => {
    try {
        const acsId = String(req.query.acsId || req.query.acs || '').trim() || null;
        const deviceToken = String(req.params.deviceId || '');

        const legacyData = await customerDevice.getCustomerDeviceData(deviceToken);
        if (legacyData && legacyData.phone) {
            const isOnline = String(legacyData.status || '').toLowerCase() === 'online';
            const clients = Array.isArray(legacyData.connectedUsers) ? legacyData.connectedUsers : [];
            return res.render('admin/acs_device', {
                user: req.session,
                device: legacyData,
                clients,
                isOnline,
                acsId: acsId || 'legacy',
                acsName: 'ACS',
                currentPage: 'acs_pro'
            });
        }

        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.status(404).send('ACS Server not found');

        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        const deviceId = deviceToken;

        const response = await axios.get(`${baseUrl}/devices`, {
            ...getAxiosConfig(server),
            params: {
                query: JSON.stringify({ _id: deviceId }),
                projection: '_id,_lastInform,_deviceId,_registered,_ip,_tags,_events,VirtualParameters,InternetGatewayDevice'
            }
        });

        const deviceData = Array.isArray(response.data) && response.data.length > 0 ? response.data[0] : null;
        if (!deviceData) return res.status(404).send('Device not found');

        let rawUser = extractPppoeUser(deviceData);
        let pppoeUser = (typeof rawUser === 'string' ? rawUser : (rawUser && rawUser._value ? String(rawUser._value) : '-')).trim();
        const activeSessionsMap = await mikrotikSvc.getActivePppoeSessionsMap().catch(() => new Map());

        const lastInform = deviceData._lastInform;
        const isOnline = (lastInform && (Date.now() - new Date(lastInform).getTime() < 900000)) ||
                         (pppoeUser && pppoeUser !== '-' && pppoeUser !== 'N/A' && activeSessionsMap.has(pppoeUser.toLowerCase()));

        // Fallbacks for detail page using the same logic as listing
        let rxPower = extractRxPower(deviceData);

        const customerName = getNestedValue(deviceData, 'VirtualParameters.CustomerName') || 
                            getNestedValue(deviceData, 'VirtualParameters.customer_name') || 
                            '-';

        let ip = extractPppoeIp(deviceData);

        const rawClients = await getLANHosts(deviceData._id, server);
        const clients = (Array.isArray(rawClients) ? rawClients : []).map((c) => ({
            hostname: c.hostname || 'Unknown',
            ip: c.ip || '-',
            mac: c.mac || '-',
            iface: c.isWiFi ? `WiFi ${c.band || ''}`.trim() : 'LAN',
            status: c.active ? 'Online' : 'Offline',
            rssi: typeof c.rssi === 'number' ? c.rssi : null
        }));

        res.render('admin/acs_device', {
            user: req.session,
            device: {
                phone: deviceData._id,
                serialNumber: deviceData._deviceId?._SerialNumber || deviceData._id,
                model: deviceData._deviceId?._ProductClass || '-',
                softwareVersion: extractSoftwareVersion(deviceData),
                status: isOnline ? 'Online' : 'Offline',
                lastInform: lastInform || null,
                lastInformRaw: lastInform || '',
                rxPower: rxPower,
                pppoeIP: ip,
                pppoeUsername: pppoeUser,
                pppoeUptime: extractPppoeUptime(deviceData),
                ssid: extractSsid(deviceData),
                wlanPassword: extractWlanPassword(deviceData),
                uptime: extractUptime(deviceData)
            },
            clients,
            isOnline,
            acsId: server.id,
            acsName: server.name,
            currentPage: 'acs_pro'
        });
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// Server tambahan = ACS eksternal: URL wajib http/https. Nilai
// "local" ditolak jujur — ACS bawaan diatur lewat use_builtin_acs
// di Pengaturan, bukan baris server (audit putaran 21).
function externalAcsUrlError(url) {
    const u = String(url || '').trim();
    if (isLocalAcsUrl(u)) {
        return 'URL "local" bukan ACS eksternal. ACS bawaan diatur lewat use_builtin_acs di Pengaturan.';
    }
    if (!/^https?:\/\//i.test(u)) return 'URL ACS eksternal harus diawali http:// atau https://';
    return null;
}

// POST /admin/acs/api/servers
router.post('/api/servers', requireAdmin, async (req, res) => {
    const { username, password, location } = req.body || {};
    const name = String(req.body?.name || '').trim();
    const url = String(req.body?.url || '').trim();
    try {
        if (!name || !url) return res.status(400).json({ success: false, message: 'Nama dan URL wajib diisi' });
        const urlError = externalAcsUrlError(url);
        if (urlError) return res.status(400).json({ success: false, message: urlError });
        db.prepare(
            'INSERT INTO genieacs_servers (name, url, username, password, location) VALUES (?, ?, ?, ?, ?)'
        ).run(name, url, username || null, password || null, location || '');
        res.json({ success: true, message: 'ACS server added' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// PUT /admin/acs/api/servers/legacy (ACS eksternal)
router.put('/api/servers/legacy', requireAdmin, express.json(), async (req, res) => {
    try {
        const url = String(req.body?.url || '').trim();
        if (!url) return res.status(400).json({ success: false, message: 'URL wajib diisi' });
        if (!/^https?:\/\//i.test(url)) return res.status(400).json({ success: false, message: 'URL harus diawali http:// atau https://' });

        const clearUsername = Boolean(req.body?.clear_username);
        const clearPassword = Boolean(req.body?.clear_password);
        const usernameInput = String(req.body?.username || '').trim();
        const passwordInput = String(req.body?.password || '');

        const currentSettings = getSettings();
        currentSettings.genieacs_url = url;

        if (clearUsername) currentSettings.genieacs_username = '';
        else if (usernameInput) currentSettings.genieacs_username = usernameInput;

        if (clearPassword) currentSettings.genieacs_password = '';
        else if (String(passwordInput || '').trim()) currentSettings.genieacs_password = String(passwordInput || '');

        const settingsPath = path.join(__dirname, '../settings.json');
        fs.writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2), 'utf8');

        res.json({ success: true, message: 'ACS eksternal berhasil diperbarui.' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// PUT /admin/acs/api/servers/:id
router.put('/api/servers/:id', requireAdmin, async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) return res.status(400).json({ success: false, message: 'Invalid server id' });

        const name = String(req.body?.name || '').trim();
        const url = String(req.body?.url || '').trim();
        if (!name || !url) return res.status(400).json({ success: false, message: 'Name and URL are required' });
        const urlError = externalAcsUrlError(url);
        if (urlError) return res.status(400).json({ success: false, message: urlError });

        const existing = db.prepare('SELECT id, password FROM genieacs_servers WHERE id = ?').get(id);
        if (!existing) return res.status(404).json({ success: false, message: 'ACS server not found' });

        const usernameRaw = req.body?.username;
        const passwordRaw = req.body?.password;
        const location = String(req.body?.location || '');

        const clearUsername = Boolean(req.body?.clear_username);
        const clearPassword = Boolean(req.body?.clear_password);

        const username = clearUsername ? null : (String(usernameRaw || '').trim() || null);

        let password = existing.password || null;
        if (clearPassword) password = null;
        else if (String(passwordRaw || '').trim()) password = String(passwordRaw || '');

        db.prepare(
            'UPDATE genieacs_servers SET name = ?, url = ?, username = ?, password = ?, location = ? WHERE id = ?'
        ).run(name, url, username, password, location, id);

        res.json({ success: true, message: 'ACS server updated' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// DELETE /admin/acs/api/servers/:id
router.delete('/api/servers/:id', requireAdmin, async (req, res) => {
    try {
        db.prepare('DELETE FROM genieacs_servers WHERE id = ?').run(req.params.id);
        res.json({ success: true, message: 'ACS server deleted' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// DELETE /admin/acs/api/device/:deviceId
router.delete('/api/device/:deviceId', requireAdmin, async (req, res) => {
    try {
        const { acsId } = req.body;
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.json({ success: false, message: 'ACS not found' });
        
        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        const deviceId = String(req.params.deviceId || '');
        
        await axios.delete(
            `${baseUrl}/devices/${encodeURIComponent(deviceId)}`,
            getAxiosConfig(server)
        );
        res.json({ success: true, message: 'Device deleted' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /admin/acs/api/remote-enable/:deviceId
router.post('/api/remote-enable/:deviceId', requireAdmin, async (req, res) => {
    try {
        const { acsId } = req.body;
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.json({ success: false, message: 'ACS not found' });
        
        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        const deviceId = String(req.params.deviceId || '');
        
        await axios.post(
            `${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`,
            { 
                name: 'setParameterValues',
                parameterValues: [['InternetGatewayDevice.X_HW_Security.AclServices.HTTPWanEnable', true, 'xsd:boolean']]
            },
            { ...getAxiosConfig(server), timeout: 10000 }
        );
        res.json({ success: true, message: 'Remote WAN enabled' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /admin/acs/api/reboot/:deviceId
router.post('/api/reboot/:deviceId', requireAdmin, async (req, res) => {
    try {
        const { acsId } = req.body;
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.json({ success: false, message: 'ACS not found' });
        
        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        const deviceId = String(req.params.deviceId || '');
        
        await axios.post(
            `${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`,
            { name: 'reboot' },
            { ...getAxiosConfig(server), timeout: 10000 }
        );
        res.json({ success: true, message: 'Reboot command sent' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /admin/acs/api/refresh/:deviceId
router.post('/api/refresh/:deviceId', requireAdmin, async (req, res) => {
    try {
        const deviceId = String(req.params.deviceId || '');
        const result = await customerDevice.requestRefresh(deviceId, {
            type: 'admin',
            id: req.session?.adminId || null,
            name: req.session?.username || req.session?.name || 'Admin',
            ip: req.ip,
            userAgent: req.headers['user-agent']
        });
        res.json({ success: !!result.ok, message: result.message });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST /admin/acs/api/bulk/refresh
router.post('/api/bulk/refresh', requireAdmin, async (req, res) => {
    try {
        const { devices } = req.body;
        if (!Array.isArray(devices) || devices.length === 0) {
            return res.status(400).json({ success: false, message: 'Daftar perangkat wajib diisi' });
        }
        
        const promises = devices.map(async (d) => {
            const deviceId = String(d.id || '');
            const result = await customerDevice.requestRefresh(deviceId, {
                type: 'admin',
                id: req.session?.adminId || null,
                name: req.session?.username || req.session?.name || 'Admin',
                ip: req.ip,
                userAgent: req.headers['user-agent']
            });
            return { id: deviceId, success: !!result.ok, message: result.message };
        });
        
        await Promise.allSettled(promises);
        res.json({ success: true, message: `Berhasil mengirim perintah summon untuk ${devices.length} perangkat.` });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST /admin/acs/api/bulk/delete
router.post('/api/bulk/delete', requireAdmin, async (req, res) => {
    try {
        const { devices } = req.body;
        if (!Array.isArray(devices) || devices.length === 0) {
            return res.status(400).json({ success: false, message: 'Daftar perangkat wajib diisi' });
        }
        
        const promises = devices.map(async (d) => {
            const deviceId = String(d.id || '');
            const acsId = String(d.acsId || '');
            const servers = getACSServers(acsId);
            if (servers.length === 0) return { id: deviceId, success: false, message: 'ACS tidak ditemukan' };
            const server = servers[0];
            const baseUrl = normalizeUrl(server.url);
            
            await axios.delete(
                `${baseUrl}/devices/${encodeURIComponent(deviceId)}`,
                getAxiosConfig(server)
            );
            return { id: deviceId, success: true };
        });
        
        await Promise.allSettled(promises);
        res.json({ success: true, message: `Berhasil menghapus ${devices.length} perangkat.` });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});


// POST /admin/acs/api/sync/all
router.post('/api/sync/all', requireAdmin, async (req, res) => {
    try {
        const servers = getACSServers();
        if (servers.length === 0) return res.json({ success: true, message: 'No servers to sync' });
        
        let total = 0;
        for (const s of servers) {
            const result = await fetchDevicesFromACS(s, [], {});
            total += result.devices.length;
            if (s.id !== 'builtin' && s.id !== 'legacy') {
                db.prepare('UPDATE genieacs_servers SET device_count = ?, last_sync = (NOW_LOCAL()) WHERE id = ?').run(result.devices.length, s.id);
            }
        }
        res.json({ success: true, message: `Sync complete. Total ${total} devices.` });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// GET /api/clients/:deviceId
router.get('/api/clients/:deviceId', requireAdmin, async (req, res) => {
    try {
        const { deviceId } = req.params;
        const { acsId } = req.query;
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.json({ success: false });

        const hosts = await getLANHosts(String(deviceId || ''), servers[0]);
        res.json({ success: true, data: hosts });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

// GET /admin/acs/api/wifi-settings/:deviceId
router.get('/api/wifi-settings/:deviceId', requireAdmin, async (req, res) => {
    try {
        const { deviceId } = req.params;
        const { acsId } = req.query;
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.status(404).json({ success: false, message: 'ACS Server not found' });
        
        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        
        const response = await axios.get(`${baseUrl}/devices`, {
            ...getAxiosConfig(server),
            params: {
                query: JSON.stringify({ _id: deviceId }),
                projection: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration,VirtualParameters.WlanPassword'
            }
        });
        
        const deviceData = Array.isArray(response.data) && response.data.length > 0 ? response.data[0] : null;
        if (!deviceData) return res.status(404).json({ success: false, message: 'Device not found' });
        
        const wlanConfig = deviceData.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration || {};
        const bands = [];
        
        // Return all SSID indices (1 to 8) that exist on the ONU
        for (let i = 1; i <= 8; i++) {
            if (wlanConfig[String(i)]) {
                const bandCfg = wlanConfig[String(i)];
                let bandPassword = getNestedValue(bandCfg, 'KeyPassphrase')
                    || getNestedValue(bandCfg, 'PreSharedKey.1.KeyPassphrase')
                    || getNestedValue(bandCfg, 'PreSharedKey.1.PreSharedKey')
                    || '';
                if ((!bandPassword || bandPassword === '-') && i === 1) {
                    const vpPassword = extractWlanPassword(deviceData);
                    bandPassword = (vpPassword && vpPassword !== '-') ? vpPassword : '';
                }
                bands.push({
                    index: String(i),
                    ssid: getNestedValue(bandCfg, 'SSID') || `SSID ${i}`,
                    password: String(bandPassword || '-'),
                    band: techAudit32.wlanSlotBand(bandCfg),
                    name: (() => { const b = techAudit32.wlanSlotBand(bandCfg);
                        return b === '24' ? `Wi-Fi 2.4GHz (SSID ${i})`
                            : b === '5' ? `Wi-Fi 5GHz (SSID ${i})`
                            : `Wi-Fi SSID ${i} (band belum terbaca)`; })()
                });
            }
        }
        
        res.json({ success: true, bands });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /admin/acs/api/device/:deviceId/ssid
router.post('/api/device/:deviceId/ssid', requireAdmin, express.json(), async (req, res) => {
    try {
        const { deviceId } = req.params;
        const ssid = String(req.body.ssid || '').trim();
        if (!ssid || ssid.length < 2) {
            return res.status(400).json({ success: false, message: 'Nama WiFi (SSID) minimal 2 karakter' });
        }

        const result = await customerDevice.updateSSID(deviceId, ssid);
        if (result.ok || result.partial) {
            if (result.mainApplied) {
                try {
                    const cust = db.prepare('SELECT id, phone, name FROM customers WHERE id = ? OR pppoe_username = ? OR genieacs_tag = ? OR onu_sn = ?').get(deviceId, deviceId, deviceId, deviceId);
                    if (cust) {
                        db.prepare('UPDATE customers SET wifi_ssid = ? WHERE id = ?').run(ssid, cust.id);
                    }
                } catch (_) {}
            }
            return res.json({ success: result.ok === true, partial: result.partial === true, ssid5g: result.ssid5g, appliedBands: result.appliedBands, failedBands: result.failedBands,
                message: result.ok ? `Nama WiFi (SSID) berhasil diubah menjadi "${ssid}"` : result.message });
        }

        return res.status(500).json({ success: false, partial: false, message: result.message || 'Gagal mengubah SSID di modem. Pastikan perangkat aktif.' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// POST /admin/acs/api/device/:deviceId/password
router.post('/api/device/:deviceId/password', requireAdmin, express.json(), async (req, res) => {
    try {
        const { deviceId } = req.params;
        const password = customerDevice.normalizeWifiPassword(req.body.password);
        if (password.length < 8 || password.length > 63) {
            return res.status(400).json({ success: false, message: 'Sandi WiFi wajib 8-63 karakter (spasi di awal/akhir tidak dihitung)' });
        }

        const result = await customerDevice.updatePassword(deviceId, password);
        if (result.ok || result.partial) {
            return res.json({ success: result.ok === true, partial: result.partial === true, appliedBands: result.appliedBands, failedBands: result.failedBands,
                message: result.ok ? 'Sandi WiFi berhasil diperbarui di modem' : result.message });
        }

        return res.status(500).json({ success: false, partial: false, message: result.message || 'Gagal mengubah sandi WiFi di modem. Pastikan perangkat aktif.' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/add-wan-status/:deviceId', requireAdmin, async (req, res) => {
    try {
        const { deviceId } = req.params;
        const workflowId = String(req.query.workflowId || '').trim();
        const rootTaskId = parseInt(req.query.rootTaskId, 10);

        if (!workflowId && !Number.isFinite(rootTaskId)) {
            return res.status(400).json({ success: false, message: 'workflowId atau rootTaskId wajib diisi' });
        }
        // Status jujur: task basi kedaluwarsa, bawaan mati dibatalkan.
        try {
            const acsSvc = require('../services/acsServerService');
            if (acsSvc.isBuiltinAcsEnabled()) acsSvc.expireStaleBuiltinTasks({ deviceId });
            else acsSvc.cancelPendingBuiltinTasks({ deviceId });
        } catch (_) {}

        let rows = [];
        if (workflowId) {
            rows = db.prepare(
                `SELECT id, name, payload, status, result, updated_at
                 FROM acs_tasks
                 WHERE device_id = ?
                   AND payload LIKE ?
                 ORDER BY id ASC
                 LIMIT 200`
            ).all(deviceId, `%"workflowId":"${workflowId}"%`);
        } else {
            rows = db.prepare(
                `SELECT id, name, payload, status, result, updated_at
                 FROM acs_tasks
                 WHERE device_id = ?
                   AND id >= ?
                 ORDER BY id ASC
                 LIMIT 200`
            ).all(deviceId, rootTaskId);
        }

        const tasks = rows.map(row => {
            let payload = {};
            try { payload = JSON.parse(row.payload || '{}'); } catch (_) { payload = {}; }
            return {
                id: Number(row.id),
                name: String(row.name || ''),
                status: String(row.status || 'pending'),
                updatedAt: row.updated_at || null,
                label: describeAddWanTask({ name: row.name, payload }),
                payload
            };
        });

        const total = tasks.length;
        const pending = tasks.filter(t => t.status === 'pending').length;
        const inProgress = tasks.filter(t => t.status === 'in_progress').length;
        const completed = tasks.filter(t => t.status === 'completed').length;
        const failed = tasks.filter(t => t.status === 'failed').length;
        const done = total > 0 && pending === 0 && inProgress === 0;
        const summary = failed > 0
            ? `Ada ${failed} task yang gagal dari ${total} task workflow.`
            : done
                ? `Workflow selesai. ${completed}/${total} task selesai.`
                : `Workflow berjalan. ${completed}/${total} task selesai.`;

        return res.json({
            success: true,
            supported: true,
            workflowId: workflowId || null,
            rootTaskId: Number.isFinite(rootTaskId) ? rootTaskId : null,
            totals: { total, pending, inProgress, completed, failed },
            done,
            hasFailure: failed > 0,
            summary,
            tasks: tasks.map(t => ({
                id: t.id,
                name: t.name,
                status: t.status,
                label: t.label,
                updatedAt: t.updatedAt
            }))
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

// POST /admin/acs/api/add-wan/:deviceId
router.post('/api/add-wan/:deviceId', requireAdmin, async (req, res) => {
    try {
        const { deviceId } = req.params;
        const {
            acsId,
            mode,
            vlanId,
            pppoeUser,
            pppoePass,
            pppoeProfile,
            autoCreateMikrotik,
            lanPorts,
            wlanSsids,
            configureWifi,
            wifiSsid24,
            wifiPass24,
            wifiSsid5,
            wifiPass5,
            dhcp
        } = req.body;
        
        // 1. Validasi awal
        const normalizedMode = String(mode || '').trim().toLowerCase();
        if (!['pppoe', 'bridge'].includes(normalizedMode)) {
            return res.json({ success: false, message: 'Mode WAN tidak valid' });
        }

        const parsedVlan = parseInt(vlanId, 10);
        if (isNaN(parsedVlan) || parsedVlan < 1 || parsedVlan > 4094) {
            return res.json({ success: false, message: 'VLAN ID tidak valid (harus 1-4094)' });
        }
        
        const trimmedPppoeUser = String(pppoeUser || '').trim();
        const trimmedPppoePass = String(pppoePass || '').trim();
        if (normalizedMode === 'pppoe' && (!trimmedPppoeUser || !trimmedPppoePass)) {
            return res.json({ success: false, message: 'Username dan password PPPoE wajib diisi untuk mode PPPoE' });
        }
        // Audit 32 #3: SSID maks 32 byte, sandi 8-63; sandi
        // kosong tidak membuka WiFi (keamanan lama utuh),
        // terbuka hanya pilihan eksplisit wifiOpen24/wifiOpen5.
        let wifi;
        try {
            wifi = techAudit32.validateAddWanWifi(req.body || {});
        } catch (e) {
            return res.json({ success: false, message: e.message });
        }
        
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.json({ success: false, message: 'ACS Server tidak ditemukan' });
        
        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        const config = getAxiosConfig(server);
        
        // 2. Auto-create MikroTik DITUNDA sampai device terbukti
        // ada (audit 29 #5): dulu secret dibuat lebih dulu,
        // device tidak ditemukan/task gagal membuat retry
        // terkunci error secret duplikat. Di bawah memakai
        // upsert idempoten.
        const addWanSecret = (normalizedMode === 'pppoe' &&
            toBool(autoCreateMikrotik)) ? {
                name: trimmedPppoeUser,
                password: trimmedPppoePass,
                profile: pppoeProfile || 'default'
            } : null;
        
        // 3. Ambil data instansi WANConnectionDevice saat ini untuk menghitung nextInstance
        const getDeviceRes = await axios.get(`${baseUrl}/devices`, {
            ...config,
            params: {
                query: JSON.stringify({ _id: deviceId }),
                projection: '_id,_deviceId.Manufacturer,_deviceId._Manufacturer,InternetGatewayDevice.WANDevice.1.WANConnectionDevice,InternetGatewayDevice.LANDevice.1.WLANConfiguration'
            }
        });
        
        const deviceData = Array.isArray(getDeviceRes.data) && getDeviceRes.data.length > 0 ? getDeviceRes.data[0] : null;
        if (!deviceData) return res.json({ success: false, message: 'CPE/Device tidak ditemukan di GenieACS' });

        if (addWanSecret) {
            try {
                await mikrotikSvc.upsertPppoeSecret(null, addWanSecret);
            } catch (mErr) {
                console.error('[AddWAN] Failed to create PPPoE Secret in MikroTik:', mErr.message);
                return res.json({ success: false, message: `Gagal membuat akun PPPoE di MikroTik: ${mErr.message}` });
            }
        }

        const manufacturer = (deviceData._deviceId?._Manufacturer || deviceData._deviceId?.Manufacturer || '').toLowerCase();
        const model = (deviceData._deviceId?._ProductClass || '').toLowerCase();
        const wlanConfig = deviceData.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration || {};
        // Audit37 #5: band slot WLAN 1-8 terbaca dari modem;
        // band diminta yang slotnya tidak ada = SEBAGIAN jujur.
        const wifiPlan = techAudit32.addWanWifiParamValues(wlanConfig, wifi);
        const wifiFields = {
            wifiAppliedBands: wifiPlan.appliedBands,
            wifiMissingBands: wifiPlan.missingBands,
            wifiEnableBands: wifiPlan.enableBands || [],
            wifiUnknownEnableBands: wifiPlan.unknownEnableBands || [],
            wifiSlots: wifiPlan.slots
        };
        const wifiPartialMessage = (wifiPlan.partial
            ? ' Wi-Fi SEBAGIAN: band ' + wifiPlan.missingBands.join(', ') +
              ' tidak ada slotnya/bandnya belum terbaca di modem, ' +
              'SSID band itu TIDAK dikirim.'
            : '') + ((wifiPlan.enableBands || []).length
            ? ' Slot Wi-Fi band ' + wifiPlan.enableBands.join(', ') +
              ' tadinya mati (Enable=false), perintah menyalakan + ' +
              'verifikasi Enable ikut dikirim; bila task itu gagal ' +
              'hasil dilaporkan SEBAGIAN.'
            : '') + ((wifiPlan.unknownEnableBands || []).length
            ? ' Slot Wi-Fi band ' + wifiPlan.unknownEnableBands.join(', ') +
              ' status Enable-nya belum terbaca/konflik di modem, perintah menyalakan + ' +
              'verifikasi Enable ikut dikirim; bila task/verifikasi itu gagal ' +
              'hasil dilaporkan SEBAGIAN, WiFi band itu belum terbukti menyala.'
            : '');
        const isBuiltinServer = String(server.id || '').trim() === 'builtin' || baseUrl === 'local';
        // Audit 32 #4: retry memakai instance WAN yang sama
        // (username PPPoE sama / instance kosong setengah jadi /
        // bridge VLAN sama), bukan membuat instance baru terus.
        const wanConnObjEarly = deviceData.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice || {};
        const reusableWan = techAudit32.findReusableWanInstance(wanConnObjEarly, {
            mode: normalizedMode, pppoeUser: trimmedPppoeUser, parsedVlan
        });

        if (isBuiltinServer) {
            const workflowId = `addwan:${deviceId}:${Date.now()}`;
            const task = buildBuiltinAddWanWorkflow({
                mode: normalizedMode,
                parsedVlan,
                pppoeUser: trimmedPppoeUser,
                pppoePass: trimmedPppoePass,
                dhcp,
                lanPorts,
                wlanSsids,
                configureWifi: wifi.configureWifi,
                wifiSsid24: wifi.wifiSsid24,
                wifiPass24: wifi.wifiPass24,
                wifiSsid5: wifi.wifiSsid5,
                wifiPass5: wifi.wifiPass5,
                wifiOpen24: wifi.wifiOpen24,
                wifiOpen5: wifi.wifiOpen5,
                manufacturer,
                model,
                wlanConfig,
                workflowMeta: {
                    workflowId,
                    workflowType: 'add_wan',
                    workflowLabel: 'Add WAN'
                }
            });

            if (reusableWan) {
                // Retry idempoten: tulis ulang parameter ke
                // instance lama, jangan buat instance baru.
                const flatTasks = techAudit32.flattenAddWanWorkflow(
                    task, reusableWan.instance, reusableWan.connectionInstance);
                if (!reusableWan.hasConnection) {
                    flatTasks.unshift({ label: 'buat koneksi WAN', critical: true, payload: {
                        name: 'addObject',
                        objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${reusableWan.instance}.${normalizedMode === 'pppoe' ? 'WANPPPConnection' : 'WANIPConnection'}.`
                    } });
                }
                const sendResult = await techAudit32.sendAddWanTasksSequential(
                    (payload) => axios.post(
                        `${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`,
                        payload, config),
                    flatTasks);
                if (!sendResult.ok) {
                    return res.json({ success: false, partial: sendResult.partial || wifiPlan.partial,
                        ...wifiFields,
                        wanInstance: reusableWan.instance, reusedInstance: true,
                        sent: sendResult.sent, failed: sendResult.failed,
                        message: 'Add WAN ' + (sendResult.partial ? 'SEBAGIAN' : 'GAGAL') +
                            ' terkirim ke instance lama ' + reusableWan.instance +
                            ' (' + sendResult.failed.map((f) => f.label).join(', ') +
                            '). Ulangi provisioning yang sama.' + wifiPartialMessage, trackingSupported: false });
                }
                return res.json({ success: !wifiPlan.partial,
                    partial: wifiPlan.partial, ...wifiFields,
                    wanInstance: reusableWan.instance,
                    reusedInstance: true, sent: sendResult.sent,
                    message: 'Add WAN ' + (wifiPlan.partial ? 'SEBAGIAN ' : '') +
                        'berhasil dikirim ulang ke instance WAN ' +
                        reusableWan.instance + ' yang sama (tidak membuat instance baru).' +
                        wifiPartialMessage, trackingSupported: false });
            }
            const taskRes = await axios.post(`${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`, task, config);
            const rootTaskId = parseInt(taskRes?.data?._id, 10);
            return res.json({
                success: !wifiPlan.partial,
                partial: wifiPlan.partial, ...wifiFields,
                message: 'Workflow Add WAN built-in ' +
                    (wifiPlan.partial ? 'SEBAGIAN ' : '') +
                    'berhasil dikirim. Progress akan dimonitor otomatis.' +
                    wifiPartialMessage,
                trackingSupported: true,
                workflowId,
                rootTaskId: Number.isFinite(rootTaskId) ? rootTaskId : null
            });
        }

        const wanConnObj = wanConnObjEarly;
        const existingKeys = Object.keys(wanConnObj).map(Number).filter(n => !isNaN(n));
        const nextInstance = reusableWan ? reusableWan.instance
            : (existingKeys.length > 0 ? Math.max(...existingKeys) + 1 : 2);
        const connectionType = normalizedMode === 'pppoe' ? 'WANPPPConnection' : 'WANIPConnection';
        const connectionInstance = reusableWan && reusableWan.hasConnection
            ? reusableWan.connectionInstance : 1;
        // Task fondasi dikumpulkan dulu, dikirim berurutan dan
        // ditunggu semua di bawah (audit 32 #4).
        const addWanTasks = [];
        if (!reusableWan) {
            addWanTasks.push({ label: 'buat instance WAN', critical: true, payload: {
                name: 'addObject',
                objectName: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.'
            } });
        }
        if (!reusableWan || !reusableWan.hasConnection) {
            addWanTasks.push({ label: 'buat koneksi WAN', critical: true, payload: {
                name: 'addObject',
                objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${nextInstance}.${connectionType}.`
            } });
        }

        const mfg = manufacturer.toLowerCase();
        const mdl = model.toLowerCase();
        const isFiberhome = mfg.includes('fiberhome') || mfg.includes('fh') || mdl.includes('an5506') || mdl.includes('hg6');
        const isF670L = mdl.includes('f670');

        const baseConnPath = `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${nextInstance}.${connectionType}.${connectionInstance}`;
        const coreParamValues = [];
        coreParamValues.push([`${baseConnPath}.Enable`, true, 'xsd:boolean']);

        // 1. ConnectionType, NAT, & Credentials (sesuai petunjuk menambahkan_wan.txt)
        if (normalizedMode === 'pppoe') {
            const connMode = isFiberhome ? 'PPPoE_Routed' : 'IP_Routed';
            coreParamValues.push(
                [`${baseConnPath}.ConnectionType`, connMode, 'xsd:string'],
                [`${baseConnPath}.NATEnabled`, true, 'xsd:boolean'],
                [`${baseConnPath}.Username`, trimmedPppoeUser, 'xsd:string'],
                [`${baseConnPath}.Password`, trimmedPppoePass, 'xsd:string']
            );
        } else {
            // Mode Bridge: PPPoE_Bridged jika pada WANPPPConnection, IP_Bridged jika WANIPConnection
            const bridgeMode = connectionType === 'WANPPPConnection' ? 'PPPoE_Bridged' : 'IP_Bridged';
            coreParamValues.push(
                [`${baseConnPath}.ConnectionType`, bridgeMode, 'xsd:string'],
                [`${baseConnPath}.NATEnabled`, false, 'xsd:boolean']
            );
        }

        // 2. ServiceList (INTERNET / TR069,INTERNET sesuai petunjuk menambahkan_wan.txt)
        const serviceList = normalizedMode === 'pppoe' ? (isFiberhome ? 'TR069,INTERNET' : 'INTERNET') : 'INTERNET';
        coreParamValues.push(
            [`${baseConnPath}.ServiceList`, serviceList, 'xsd:string']
        );

        addWanTasks.push({ label: 'parameter inti WAN', critical: true, payload: {
            name: 'setParameterValues',
            parameterValues: coreParamValues
        } });

        // 3. Port & Interface Binding (Format Full TR-069 Path sesuai petunjuk menambahkan_wan.txt)
        const lanPortsArray = normalizeSelectionArray(lanPorts);
        const wlanSsidsArray = normalizeSelectionArray(wlanSsids);
        const bindings = buildTr069LanWlanBindings(lanPortsArray, wlanSsidsArray, {
            wanInterfacePath: isF670L ? baseConnPath : null
        });

        const vendorParamValues = [];
        // ServiceList varian vendor
        vendorParamValues.push(
            [`${baseConnPath}.X_CMCC_ServiceList`, serviceList, 'xsd:string'],
            [`${baseConnPath}.X_CT-COM_ServiceList`, serviceList, 'xsd:string'],
            [`${baseConnPath}.X_CU_ServiceList`, serviceList, 'xsd:string'],
            [`${baseConnPath}.X_BROADCOM_COM_ServiceList`, serviceList, 'xsd:string']
        );

        // Binding multi-vendor (Full Path)
        if (bindings.fullPathsString) {
            vendorParamValues.push(
                [`${baseConnPath}.X_CMCC_LanInterface`, bindings.fullPathsString, 'xsd:string'],
                [`${baseConnPath}.X_CT-COM_LanInterface`, bindings.fullPathsString, 'xsd:string'],
                [`${baseConnPath}.X_CU_LanInterface`, bindings.fullPathsString, 'xsd:string'],
                [`${baseConnPath}.X_BROADCOM_COM_Default_Bind`, bindings.fullPathsString, 'xsd:string']
            );
        }

        // 4. VLAN Configuration & Vendor-Specific Binding
        if (mfg.includes('huawei')) {
            vendorParamValues.push(
                [`${baseConnPath}.X_HW_VLAN`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_HW_VLANID`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_HW_VLANMark`, true, 'xsd:boolean'],
                [`${baseConnPath}.X_HW_WANMode`, normalizedMode === 'pppoe' ? 'WAN_PPPOE' : 'WAN_BRIDGE', 'xsd:string']
            );
            if (bindings.lanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_HW_LANBind`, bindings.lanShortString, 'xsd:string']);
            }
            if (bindings.wlanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_HW_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
            }
        } else if (mfg.includes('zte') || mfg.includes('ciot') || mfg.includes('cmdc')) {
            vendorParamValues.push(
                [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_ZTE_VLAN`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_CMCC_VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_CMCC_VLANMode`, 1, 'xsd:unsignedInt']
            );
            if (bindings.lanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_ZTE_LANBind`, bindings.lanShortString, 'xsd:string']);
            }
            if (bindings.wlanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_ZTE_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
            }
        } else {
            vendorParamValues.push(
                [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt']
            );
        }

        // Vendor params per-parameter: satu tidak didukung
        // tidak menggugurkan yang lain, tetapi kegagalannya
        // dicatat dan dilaporkan parsial (audit 32 #4).
        for (const pv of vendorParamValues) {
            addWanTasks.push({ label: 'parameter vendor ' + String(pv[0]).split('.').pop(), payload: {
                name: 'setParameterValues',
                parameterValues: [pv]
            } });
        }
        addWanTasks.push({ label: 'DHCP LAN', payload: {
            name: 'setParameterValues',
            parameterValues: [[`InternetGatewayDevice.LANDevice.1.LANHostConfigManagement.DHCPServerEnable`, toBool(dhcp), 'xsd:boolean']]
        } });

        // 5. Wi-Fi (audit 32 #3): sandi kosong = keamanan lama
        // utuh; terbuka hanya pilihan eksplisit.
        const wifiParamValues = wifiPlan.values;
        for (const wp of wifiParamValues) {
            addWanTasks.push({ label: 'WiFi ' + String(wp[0]).split('.').slice(-2).join('.'), payload: {
                name: 'setParameterValues',
                parameterValues: [wp]
            } });
        }
        // Audit41 #7: jalur ACS eksternal wajib antre
        // verifikasi getParameterValues (inti WAN + SSID/
        // Enable vendor WiFi) sama jalur built-in; refresh
        // saja bukan bukti parameter terpasang. Task ini
        // gagal = hasil SEBAGIAN di bawah, bukan sukses.
        addWanTasks.push({ label: 'verifikasi hasil provisioning', payload: {
            name: 'getParameterValues',
            parameterNames: Array.from(new Set([
                `${baseConnPath}.Enable`,
                `${baseConnPath}.ConnectionType`,
                `${baseConnPath}.ExternalIPAddress`,
                `${baseConnPath}.Uptime`,
                ...(normalizedMode === 'pppoe'
                    ? [`${baseConnPath}.Username`, `${baseConnPath}.NATEnabled`] : []),
                ...(wifiPlan.verifyNames || [])
            ]))
        } });
        addWanTasks.push({ label: 'refresh perangkat', payload: {
            name: 'refreshObject',
            objectName: ''
        } });

        // Audit 32 #4: TUNGGU semua task; gagal tidak ditelan.
        const sendResult = await techAudit32.sendAddWanTasksSequential(
            (payload) => axios.post(
                `${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`,
                payload, config),
            addWanTasks);
        if (!sendResult.ok) {
            return res.json({
                success: false,
                partial: sendResult.partial || wifiPlan.partial,
                ...wifiFields,
                wanInstance: nextInstance,
                reusedInstance: Boolean(reusableWan),
                sent: sendResult.sent,
                failed: sendResult.failed,
                message: 'Add WAN ' + (sendResult.partial ? 'SEBAGIAN' : 'GAGAL') +
                    ' terkirim (' + sendResult.sent.length + ' berhasil, ' +
                    sendResult.failed.length + ' gagal: ' +
                    sendResult.failed.map((f) => f.label).join(', ') +
                    '). WAN belum tentu jadi; ulangi provisioning yang sama, instance WAN ' +
                    nextInstance + ' yang sama akan dipakai lagi.' +
                    wifiPartialMessage,
            trackingSupported: false
            });
        }
        res.json({ success: !wifiPlan.partial,
            partial: wifiPlan.partial, ...wifiFields,
            wanInstance: nextInstance,
            reusedInstance: Boolean(reusableWan),
            sent: sendResult.sent,
            message: (wifiPlan.partial
                ? 'Antrean tugas Add WAN SEBAGIAN terkirim ke GenieACS.'
                : 'Semua antrean tugas Add WAN (dan Wi-Fi) + verifikasi getParameterValues berhasil dikirimkan ke GenieACS; hasil akhir menunggu modem menjalankan antrean itu.') +
                wifiPartialMessage,
            trackingSupported: false });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router._internals = { enrichDevicesWithCustomerNames };
module.exports = router;
