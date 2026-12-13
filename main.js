/* SPDX-License-Identifier: GPL-3.0-only */
/*
 * Copyright Contributors to the ioBroker.openknx project
 */

"use strict";

/*
 * Created with @iobroker/create-adapter v2.3.0
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = require("@iobroker/adapter-core");
const { KNXClient, KNXClientEvents, dptlib, logStream } = require("knxultimate");
const { setLogLevel: setKnxLogLevel } = require("knxultimate/build/KnxLog");
const loadMeasurement = require("./lib/loadMeasurement");
const projectImport = require("./lib/projectImport");
const tools = require("./lib/tools.js");
const DoubleKeyedMap = require("./lib/doubleKeyedMap.js");
const { parseKnxproj } = require("./lib/knxproj/index.js");

class openknx extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    constructor(options) {
        super({
            ...options,
            name: "openknx",
        });
        this.gaList = new DoubleKeyedMap();
        this.autoreaddone = false;
        this.on("ready", this.onReady.bind(this));
        this.on("stateChange", this.onStateChange.bind(this));
        this.on("message", this.onMessage.bind(this));
        this.on("objectChange", this.onObjectChange.bind(this));
        this.on("unload", this.onUnload.bind(this));

        this.mynamespace = this.namespace;
        this.isForeign = false;
        this.knxConnection = undefined;
        this.connected = false;

        this.timeout1 = undefined;
        this.timeout2 = undefined;
        this.interval1 = undefined;
        this.reconnectCount = 0;
        this.reconnectTimer = undefined;
        this.stopping = false;
        this.linkedStateMap = {}; // foreignStateId → knxObjectId (reverse lookup for Direct Link)
        this.cyclicTimer = undefined;
        this.cyclicLastSent = new Map(); // knxObjectId → timestamp (ms)
        this.cyclicTimeouts = [];
        this.syncTimeouts = [];
        this.linkedWriteQueue = new Map(); // ga → {writeVal, dpt, knxId, foreignId, mode}
        this.linkedWriteDrainTimer = undefined;
        this.linkedWriteIntervalMs = 0;
        this.outboundWriteLog = []; // {ts, mode, ga} ring of last 60s of outbound writes for burst diagnostics
        this.queueHealthTimer = undefined;
        this.queueStuckSinceMs = 0; // ms timestamp when stuck condition first observed
        this.ackTimeoutByGa = new Map(); // ga → count of ACK timeouts since last connect
        this.unconfirmedByGa = new Map(); // ga → {count, reportedAt} of telegrams without confirmation since last connect
        this.lastConnectionProbe = 0; // ms timestamp of the last checkConnection() call

        // redirect log from KNXUltimate (winston-based logStream) to adapter log
        // Collapse multiline messages (stack traces) into a single line
        this.logHandler = entry => {
            // knxultimate's customKNXFormat wraps info.level in ANSI color codes;
            // strip them before comparing or the level falls through to silly.
            const stripAnsi = s =>
                typeof s === "string" ? s.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "") : s;
            const level = stripAnsi(entry.level)?.toLowerCase();
            const msg = stripAnsi(entry.message || String(entry)).replace(/\n/g, " | ");
            if (level === "error") {
                if (this.stopping) {
                    return;
                }
                this.log.warn(`KNXENGINE: ${msg}`);
            } else if (level === "warn") {
                this.log.warn(msg);
            } else if (level === "info") {
                this.log.info(msg);
            } else if (level === "debug") {
                this.log.debug(msg);
            } else {
                this.log.silly(msg);
            }
        };
        logStream.on("data", this.logHandler);
    }

    _knxultimateLogLevel() {
        const candidates = [
            this.log && this.log.level,
            this.common && this.common.loglevel,
            this.systemConfig && this.systemConfig.log && this.systemConfig.log.level,
        ];
        const lvl = (candidates.find(v => typeof v === "string" && v.length) || "info").toLowerCase();
        if (lvl === "silly") {
            return "trace";
        }
        if (lvl === "debug") {
            return "debug";
        }
        return "info";
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        // adapter initialization

        // Note: knxultimate creates its winston logger lazily inside KNXClient's
        // constructor, so calling setLogLevel here is a no-op (no loggers exist yet).
        // The actual level is forwarded via the `loglevel` option passed to KNXClient
        // (see _knxultimateLogLevel), which the constructor applies after creating
        // the logger. We keep this call only to update an already-created logger on
        // a later reconnect/reload.
        try {
            const knxLevel = this._knxultimateLogLevel();
            setKnxLogLevel(knxLevel);
            if (knxLevel !== "info") {
                this.log.info(`knxultimate log level: ${knxLevel}`);
            }
        } catch (e) {
            this.log.debug(`knxultimate setLogLevel failed: ${e.message}`);
        }

        //after installation
        if (tools.isEmptyObject(this.config)) {
            this.log.warn("Adapter configuration missing, please do configuration first.");
            return;
        }

        // waitForAck: pass-through to knxultimate (inverted). Default false skips
        // the L_DATA.con wait for highest throughput on robust gateways. Set
        // true (recommended for MDT SCN-IP100.x) to enable ACK-based flow
        // control which prevents tunnel buffer overflows.
        // maxSendRate: Direct Link write throttle in telegrams/s. 0 = unlimited.
        // When > 0, writes are coalesced per GA (latest value wins) and drained
        // at 1000/maxSendRate ms intervals.
        this.waitForAck = this.config.waitForAck === true;
        this.effectiveSendInterval = this.config.sendInterval || 25;
        const maxRate = Number(this.config.maxSendRate) || 0;
        this.linkedWriteIntervalMs = maxRate > 0 ? Math.ceil(1000 / maxRate) : 0;

        if (this.config.targetNamespace && this.config.targetNamespace !== this.namespace) {
            this.mynamespace = this.config.targetNamespace;
            this.isForeign = true;
            this.log.info(`Using namespace ${this.mynamespace}`);
            await this.subscribeForeignStatesAsync(`${this.mynamespace}.*`);
            await this.subscribeForeignObjectsAsync(`${this.mynamespace}.*`);
        } else {
            this.subscribeStates("*");
            await this.subscribeObjectsAsync("*");
        }
        // Ensure info objects exist (may be missing after clean re-import)
        await this.setObjectNotExistsAsync("info", { type: "channel", common: { name: "Information" }, native: {} });
        await this.setObjectNotExistsAsync("info.connection", {
            type: "state",
            common: {
                role: "indicator.connected",
                name: "KNX Gateway connected",
                type: "boolean",
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync("info.busload", {
            type: "state",
            common: { role: "info", name: "Busload", type: "number", read: true, write: false, def: 0, unit: "%" },
            native: {},
        });
        await this.setObjectNotExistsAsync("info.messagecount", {
            type: "state",
            common: { role: "info", name: "Message count", type: "number", read: true, write: false, def: 0 },
            native: {},
        });
        this.setState("info.busload", 0, true);

        this.main(true);
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback
     */
    onUnload(callback) {
        try {
            // Here you must clear all timeouts or intervals that may still be active
            clearTimeout(this.timeout1);
            clearTimeout(this.timeout2);
            clearInterval(this.interval1);
            clearInterval(this.autoreadTimer);
            clearTimeout(this.reconnectTimer);
            clearInterval(this.cyclicTimer);
            for (const t of this.syncTimeouts || []) {
                clearTimeout(t);
            }
            for (const t of this.cyclicTimeouts || []) {
                clearTimeout(t);
            }
            this.stopQueueHealthMonitor();
            this.stopLinkedWriteDrain();
            this.linkedWriteQueue.clear();
            this.stopping = true;
            this.connected = false;

            const cleanupLogHandler = () => {
                // Remove logStream listener to prevent memory leak
                // MUST be done after Disconnect, otherwise Disconnect-Logs are lost
                if (this.logHandler) {
                    logStream.removeListener("data", this.logHandler);
                }
            };

            if (this.knxConnection) {
                // Prevent processing of late events during shutdown
                this.knxConnection.removeAllListeners();

                // Disconnect with timeout fallback
                const disconnectTimeout = setTimeout(() => {
                    cleanupLogHandler();
                    callback();
                }, 2000);

                this.knxConnection
                    .Disconnect()
                    .then(() => {
                        clearTimeout(disconnectTimeout);
                        cleanupLogHandler();
                        callback();
                    })
                    .catch(err => {
                        this.log.warn(`Error during KNX disconnect: ${err}`);
                        clearTimeout(disconnectTimeout);
                        cleanupLogHandler();
                        callback();
                    });
            } else {
                cleanupLogHandler();
                callback();
            }
        } catch (e) {
            this.log.error(`Error in onUnload: ${e}`);
            // In case of error we should still try to clean up and call the callback
            if (this.logHandler) {
                logStream.removeListener("data", this.logHandler);
            }
            callback();
        }
    }

    // New message arrived. obj is array with current messages
    // triggered from admin page read in knx project
    getDptList() {
        const list = [];
        for (const dptKey of Object.keys(dptlib.dpts).sort((a, b) => {
            const na = parseInt(a.replace("DPT", ""));
            const nb = parseInt(b.replace("DPT", ""));
            return na - nb;
        })) {
            const dptObj = dptlib.dpts[dptKey];
            const baseNum = dptKey.replace("DPT", "");
            list.push({ value: dptKey, label: `${baseNum} - ${dptObj.basetype?.desc || dptKey}` });
            if (dptObj.subtypes) {
                for (const sub of Object.keys(dptObj.subtypes).sort()) {
                    const st = dptObj.subtypes[sub];
                    list.push({ value: `${dptKey}.${sub}`, label: `${baseNum}.${sub} - ${st.name || st.desc || ""}` });
                }
            }
        }
        return list;
    }

    onMessage(obj) {
        if (typeof obj === "object") {
            switch (obj.command) {
                case "import": {
                    this.log.info("ETS XML import...");
                    const doXmlImport = () => {
                        projectImport.parseInput(this, obj.message.xml, (parseError, res) => {
                            this._finishImport(res, parseError, obj);
                        });
                    };
                    if (obj.message.cleanImport) {
                        this.log.info("Clean import: deleting all existing KNX objects before import...");
                        this.cleanImport()
                            .then(doXmlImport)
                            .catch(e => {
                                this.log.error(`Clean import failed: ${e.message}`);
                                if (obj.callback) {
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        { error: `Clean import failed: ${e.message}`, count: 0 },
                                        obj.callback,
                                    );
                                }
                            });
                    } else {
                        doXmlImport();
                    }
                    break;
                }
                case "importKnxprojStart": {
                    this.knxprojChunks = [];
                    this.log.info(
                        `ETS .knxproj chunked import started (${obj.message.totalChunks} chunks, ${obj.message.sizeMB} MB)`,
                    );
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, {}, obj.callback);
                    }
                    break;
                }
                case "importKnxprojChunk": {
                    // Decode each chunk to Buffer immediately to avoid keeping full base64 string in memory
                    this.knxprojChunks[obj.message.index] = Buffer.from(obj.message.data, "base64");
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, {}, obj.callback);
                    }
                    break;
                }
                case "importKnxprojEnd": {
                    this.log.info("ETS .knxproj all chunks received, assembling...");
                    const buffer = Buffer.concat(this.knxprojChunks);
                    this.knxprojChunks = null;
                    const doKnxprojImport = async () => {
                        try {
                            this.log.info(`knxproj file size: ${(buffer.length / 1024 / 1024).toFixed(1)} MB`);
                            // Warn if heap limit might be too low for large projects
                            const v8 = require("node:v8");
                            const heapStats = v8.getHeapStatistics();
                            const heapLimitMB = Math.round(heapStats.heap_size_limit / 1024 / 1024);
                            const fileSizeMB = buffer.length / 1024 / 1024;
                            if (fileSizeMB > 10 && heapLimitMB < 1024) {
                                this.log.warn(
                                    `Large knxproj (${fileSizeMB.toFixed(0)} MB) with ${heapLimitMB} MB heap limit. If the adapter crashes with "heap out of memory", increase Node.js memory: Instances > openknx > wrench icon > Node.js Options: --max-old-space-size=2048`,
                                );
                            }
                            const password = obj.message.password || undefined;
                            const language = obj.message.language || undefined;
                            this.log.debug("knxproj: extracting ZIP and parsing XML...");
                            const knxProject = await parseKnxproj(buffer, password, language);
                            const gaCount = knxProject.groupAddresses
                                ? Object.keys(knxProject.groupAddresses).length
                                : 0;
                            this.log.info(`knxproj: parsed ${gaCount} group addresses`);
                            const res = projectImport.convertKnxProject(this, knxProject);
                            this.log.info(`knxproj: converted to ${res.objects.length} ioBroker objects`);
                            await this._createRoomEnums(res.rooms);
                            this.log.debug(`knxproj: created ${Object.keys(res.rooms || {}).length} room enums`);
                            this._finishImport(res.objects, res.error, obj);
                        } catch (e) {
                            this.log.error(`knxproj import failed: ${e.message}`);
                            if (obj.callback) {
                                this.sendTo(
                                    obj.from,
                                    obj.command,
                                    {
                                        error: e.message,
                                        count: 0,
                                        needsPassword: e.name === "InvalidPasswordException",
                                    },
                                    obj.callback,
                                );
                            }
                        }
                    };
                    if (obj.message.cleanImport) {
                        this.log.info("Clean import: deleting all existing KNX objects before import...");
                        this.cleanImport()
                            .then(doKnxprojImport)
                            .catch(e => {
                                this.log.error(`Clean import failed: ${e.message}`);
                                if (obj.callback) {
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        { error: `Clean import failed: ${e.message}`, count: 0 },
                                        obj.callback,
                                    );
                                }
                            });
                    } else {
                        doKnxprojImport();
                    }
                    break;
                }
                case "createAlias":
                    this.log.info("Create aliases...");
                    projectImport.findStatusGAs(
                        this,
                        this.gaList,
                        obj.message.aliasRegexp,
                        obj.message.aliasSimilarity,
                        obj.message.aliasPath,
                        obj.message.aliasRange,
                        obj.message.aliasNoOverwrite,
                        (count, err) => {
                            if (obj.callback) {
                                const res = {
                                    error: err,
                                    count: count,
                                };
                                this.sendTo(obj.from, obj.command, res, obj.callback);
                            }
                        },
                    );
                    break;
                case "detectInterface":
                    this.log.info("Detect Interface...");
                    KNXClient.discoverInterfaces()
                        .then(interfaces => {
                            this.log.info(`Discovery found ${interfaces.length} interface(s)`);
                            this.log.info(`Discovery raw result: ${JSON.stringify(interfaces)}`);
                            if (obj.callback) {
                                if (interfaces.length === 0) {
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        { error: "No KNX interfaces found", devicesFound: 0 },
                                        obj.callback,
                                    );
                                    return;
                                }
                                const all = interfaces.map(i => ({
                                    ip: i.ip,
                                    port: i.port,
                                    knxAdr: i.ia,
                                    deviceName: i.name,
                                    services: i.services,
                                    type: i.type,
                                    transport: i.transport,
                                }));
                                const res = {
                                    error: null,
                                    ip: all[0].ip,
                                    port: all[0].port,
                                    knxAdr: all[0].knxAdr,
                                    deviceName: all[0].deviceName,
                                    devicesFound: all.length,
                                    interfaces: all,
                                };
                                this.sendTo(obj.from, obj.command, res, obj.callback);
                            }
                        })
                        .catch(err => {
                            this.log.warn(`Discovery failed: ${err.message}`);
                            if (obj.callback) {
                                this.sendTo(
                                    obj.from,
                                    obj.command,
                                    { error: err.message, devicesFound: 0 },
                                    obj.callback,
                                );
                            }
                        });
                    break;
                case "getDptList": {
                    const list = this.getDptList();
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, list, obj.callback);
                    }
                    break;
                }
                case "restart":
                    this.log.info("Restarting...");
                    this.restart();
                    break;
                case "read": {
                    // Trigger a GroupValue_Read without writing the ioBroker state.
                    // The admin "Read" button uses this instead of setState({q:0x10})
                    // so read-only states don't get a transient dummy value written
                    // (which produced a js-controller "read-only written without ack"
                    // warning and a short value flicker before the real response).
                    const readId = obj.message?.id;
                    const gaData = readId ? this.gaList.getDataById(readId) : null;
                    if (!gaData) {
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, { error: `Unknown GA object: ${readId}` }, obj.callback);
                        }
                        break;
                    }
                    try {
                        this.watchOutcome(
                            this.knxConnection.read(gaData.native.address),
                            "read",
                            gaData.native.address,
                            `Read ${readId}`,
                        );
                        this.trackOutboundWrite("read");
                        this.log.debug(`Outbound GroupValue_Read to GA ${gaData.native.address} (via read command)`);
                        if (obj.callback) {
                            this.sendTo(
                                obj.from,
                                obj.command,
                                { result: "ok", ga: gaData.native.address },
                                obj.callback,
                            );
                        }
                    } catch (e) {
                        this.log.warn(`GroupValue_Read failed for ${gaData.native.address}: ${e.message}`);
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, { error: e.message }, obj.callback);
                        }
                    }
                    break;
                }
                default:
                    this.log.warn(`Unknown command: ${obj.command}`);
                    break;
            }
        }
        return true;
    }

    /**
     * Create enum.rooms.* objects from the rooms map produced by convertKnxProject.
     *
     * @param {{[key: string]: {name: string, members: string[]}}} rooms
     */
    async _createRoomEnums(rooms) {
        if (!rooms || Object.keys(rooms).length === 0) {
            return;
        }
        for (const [roomPath, roomInfo] of Object.entries(rooms)) {
            const enumId = `enum.rooms.${roomPath}`;
            const members = roomInfo.members.map(m => `${this.namespace}.${m}`);
            try {
                const existing = await this.getForeignObjectAsync(enumId);
                if (existing) {
                    // Merge members into existing enum
                    const existingMembers = existing.common.members || [];
                    const merged = [...new Set([...existingMembers, ...members])];
                    existing.common.members = merged;
                    await this.setForeignObjectAsync(enumId, existing);
                } else {
                    await this.setForeignObjectAsync(enumId, {
                        _id: enumId,
                        type: "enum",
                        common: {
                            name: roomInfo.name,
                            members: members,
                        },
                        native: {},
                    });
                }
                this.log.debug(`Created/updated room enum ${enumId} with ${members.length} members`);
            } catch (e) {
                this.log.warn(`Could not create room enum ${enumId}: ${e.message}`);
            }
        }
        this.log.info(`Created ${Object.keys(rooms).length} room enums from ETS project locations`);
    }

    /**
     * Common import finish logic shared between XML and knxproj import.
     */
    _finishImport(res, parseError, obj) {
        this.log.info(`Importing ${res.length} objects into ioBroker...`);
        this.updateObjects(res, 0, obj.message.onlyAddNewObjects, (updateError, length) => {
            const msg = {
                error:
                    parseError && parseError.length == 0
                        ? updateError
                        : `${parseError ? parseError : ""}<br/>${updateError}`,
                count: length,
            };

            this.removeUnusedObjects(res, obj.message.removeUnusedObjects);

            this.log.info(`Project import finished with ${length} GAs`);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, msg, obj.callback);
            }
        });
    }

    /*
     * remove knx elements that are not found in the current import file
     */
    async removeUnusedObjects(importObjects, removeUnusedObjects) {
        // In foreign-namespace mode (targetNamespace set), the adapter's own
        // getAdapterObjectsAsync would return openknx.0.* — empty for our purposes.
        // List from the configured target namespace instead and use the foreign API
        // for deletion accordingly.
        let objects;
        if (this.isForeign) {
            const list = await new Promise(resolve => {
                this.getObjectList(
                    { startkey: `${this.mynamespace}.`, endkey: `${this.mynamespace}.香` },
                    (err, result) => resolve(err ? null : result),
                );
            });
            objects = {};
            if (list && Array.isArray(list.rows)) {
                for (const row of list.rows) {
                    objects[row.id] = row.value;
                }
            }
        } else {
            objects = await this.getAdapterObjectsAsync();
        }
        const delFn = this.isForeign ? this.delForeignObject.bind(this) : this.delObject.bind(this);
        let staleCount = 0;

        Object.entries(objects).forEach(object => {
            if (
                object[1].native &&
                Object.keys(object[1].native).length === 0 &&
                Object.getPrototypeOf(object[1].native) === Object.prototype
            ) {
                // object is no knx element, skip
            } else {
                const found = importObjects.find(element => `${this.mynamespace}.${element._id}` === object[0]);
                if (!found) {
                    // knx element in object tree not found in import file
                    staleCount++;
                    if (removeUnusedObjects) {
                        this.log.info(`Deleting stale KNX object: ${object[0]}`);
                        delFn(object[0], err => {
                            if (err) {
                                this.log.warn(`could not delete object ${object[0]}`);
                            }
                        });
                    } else {
                        this.log.info(
                            `Stale KNX object kept: ${object[0]} (not in current import file). Enable "remove unused objects" in adapter settings to delete it automatically.`,
                        );
                    }
                }
            }
        });

        if (staleCount > 0 && !removeUnusedObjects) {
            this.log.info(
                `${staleCount} stale KNX object(s) kept (not in current import file). Enable "remove unused objects" in adapter settings if you want them deleted on import.`,
            );
        }
    }

    /*
     * delete all existing KNX objects before a clean re-import
     */
    async cleanImport() {
        if (this.isForeign) {
            // foreign-namespace mode: KNX objects live under mynamespace, not the
            // adapter's own namespace. delObjectAsync('') would only delete openknx.0.*
            // (info.connection etc.) and miss the actual KNX states.
            const list = await new Promise(resolve => {
                this.getObjectList(
                    { startkey: `${this.mynamespace}.`, endkey: `${this.mynamespace}.香` },
                    (err, result) => resolve(err ? null : result),
                );
            });
            if (list && Array.isArray(list.rows)) {
                for (const row of list.rows) {
                    if (row.id.indexOf(".info.") !== -1) {
                        continue;
                    }
                    await this.delForeignObjectAsync(row.id).catch(() => {});
                }
            }
        } else {
            try {
                await this.delObjectAsync("", { recursive: true });
            } catch (e) {
                this.log.warn(`delObjectAsync("") failed (${e.message}), falling back to manual deletion`);
                const objects = await this.getAdapterObjectsAsync();
                for (const id of Object.keys(objects)) {
                    await this.delObjectAsync(id).catch(() => {});
                }
            }
        }
        this.log.info("cleanImport: deleted all existing KNX objects");
        // Re-create info objects that are needed during runtime
        await this.setObjectNotExistsAsync("info.busload", {
            type: "state",
            common: { role: "info", name: "Busload", type: "number", read: true, write: false, def: 0, unit: "%" },
            native: {},
        });
        await this.setObjectNotExistsAsync("info.messagecount", {
            type: "state",
            common: { role: "info", name: "Message count", type: "number", read: true, write: false, def: 0 },
            native: {},
        });
    }

    // write found communication objects to adapter object tree
    updateObjects(objects, i, onlyAddNewObjects, callback) {
        if (i > 0 && i % 100 === 0) {
            this.log.debug(`updateObjects: ${i}/${objects.length} objects written`);
        }
        if (i >= objects.length) {
            // end of recursion reached
            let err = this.warnDuplicates(objects);

            this.getObjectList(
                {
                    startkey: this.mynamespace,
                    endkey: `${this.mynamespace}\u9999`,
                },
                (e, result) => {
                    const gas = [];
                    const duplicates = [];
                    if (result) {
                        result.rows.forEach(element => {
                            if (element.value?.native?.address) {
                                gas.push(`${element.value.native.address} ${element.value.common.name}`);
                            }
                        });
                    }
                    const tempArray = [...gas].sort();
                    for (let i = 0; i < tempArray.length; i++) {
                        if (tempArray[i + 1] === tempArray[i]) {
                            duplicates.push(tempArray[i]);
                        }
                    }
                    const message = `Objects imported where objects exist that have same KNX group address: ${duplicates}`;
                    if (duplicates.length) {
                        this.log.warn(message);
                        err ? (err = `${err}<br/>${message}`) : (err = message);
                    }

                    if (typeof callback === "function") {
                        callback(err, objects.length);
                    }
                },
            );
            return;
        }
        if (onlyAddNewObjects) {
            // if user setting Add only new Objects write only new objects
            // extend object would overwrite user made element changes if known in the import, not intended
            const id = `${this.mynamespace}.${objects[i]._id}`;
            const setNotExists = this.isForeign
                ? this.setForeignObjectNotExists.bind(this)
                : this.setObjectNotExists.bind(this);
            setNotExists(id, objects[i], err => {
                if (err) {
                    this.log.warn(`error store Object ${objects[i]._id} ${err ? ` ${err}` : ""}`);
                }
                this.timeout1 = setTimeout(
                    this.updateObjects.bind(this),
                    0,
                    objects,
                    i + 1,
                    onlyAddNewObjects,
                    callback,
                );
            });
        } else {
            // setObjet to overwrite all existing settings, default
            const id = `${this.mynamespace}.${objects[i]._id}`;
            const setObj = this.isForeign ? this.setForeignObject.bind(this) : this.setObject.bind(this);
            setObj(id, objects[i], err => {
                if (err) {
                    this.log.warn(`error store Object ${objects[i]._id}${err ? ` ${err}` : ""}`);
                }
                this.timeout2 = setTimeout(
                    this.updateObjects.bind(this),
                    0,
                    objects,
                    i + 1,
                    onlyAddNewObjects,
                    callback,
                );
            });
        }
    }

    /*
     * IOBroker Object tree cannot store 2 objects of same name, warn
     * In ETS it is possible as long as GA is different
     */
    warnDuplicates(objects) {
        const arr = [];
        const duplicates = [];

        for (const object of objects) {
            arr.push(object._id);
        }
        const tempArray = [...arr].sort();
        for (let i = 0; i < tempArray.length; i++) {
            if (tempArray[i + 1] === tempArray[i]) {
                duplicates.push(tempArray[i]);
            }
        }

        const message = `New object with an already existing Group Address name has not been created: ${duplicates}`;
        if (duplicates.length && this.log) {
            this.log.warn(message);
        }
        return duplicates.length ? message : "";
    }

    // obj to string and date to number for iobroker from knx stack
    convertType(val) {
        let ret;
        // convert, state value for iobroker to set has to be one of type "string", "number", "boolean" and additionally type "object"
        if (val instanceof Date) {
            // convert Date to number
            ret = Number(new Date(val));
        } else if (typeof val === "bigint") {
            // DPT29 returns BigInt which ioBroker cannot store
            ret = val.toString();
        } else if (Buffer.isBuffer(val)) {
            // before object check
            ret = val.toString("hex");
        } else if (typeof val === "object") {
            // https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/objectsschema.md#states
            ret = JSON.stringify(val);
        } else {
            // keep string, boolean and number
            ret = val;
        }

        return ret;
    }

    /**
     * Is called if a subscribed state changes
     * state.ack is received with value false if set by user (nodered, script...), here we set it.
     * https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/adapterdev.md
     *
     * @param {string} id
     * @param {ioBroker.State | null | undefined} state
     */
    async onStateChange(id, state) {
        let isRaw = false;

        if (!id || !state /*obj deleted*/ || typeof state !== "object") {
            return "invalid input";
        }

        // Direct Link: Check if this is a linked foreign state
        const linkedKnxId = this.linkedStateMap[id];
        if (linkedKnxId) {
            // Skip changes from our own adapter (avoid loops)
            if (state.from && state.from.startsWith(`system.adapter.${this.namespace}`)) {
                return "own change";
            }
            // Only react when the value actually changed (ts === lc)
            if (state.ts !== state.lc) {
                return "value unchanged";
            }
            if (!this.connected || !this.knxConnection) {
                return "not connected";
            }
            const gaData = this.gaList.getDataById(linkedKnxId);
            if (gaData?.native?.address && gaData?.native?.dpt) {
                const mode = gaData.native.linkedStateMode || "direct";
                let writeVal = state.val;

                // Threshold filter: skip if value change is below threshold
                const threshold = gaData.native.linkedStateThreshold;
                if (threshold > 0 && typeof state.val === "number") {
                    const curState = this.isForeign
                        ? await this.getForeignStateAsync(linkedKnxId)
                        : await this.getStateAsync(linkedKnxId);
                    if (curState?.val != null && typeof curState.val === "number") {
                        if (Math.abs(state.val - curState.val) < threshold) {
                            return "below threshold";
                        }
                    }
                }

                if (mode === "trigger" || mode === "toggle") {
                    // trigger/toggle: only react on EIN, ignore AUS (release events)
                    if (!state.val) {
                        return "trigger skip";
                    }
                }

                if (mode === "toggle") {
                    // read current KNX state and invert
                    const curState = this.isForeign
                        ? await this.getForeignStateAsync(linkedKnxId)
                        : await this.getStateAsync(linkedKnxId);
                    writeVal = !curState?.val;
                }

                // Debounce: skip if a previous write happened within linkedStateDebounce seconds.
                // Default 1s when undefined (e.g. legacy GA without explicit setting); 0 disables.
                const debounceSecRaw = gaData.native.linkedStateDebounce;
                const debounceSec = debounceSecRaw === undefined ? 1 : Number(debounceSecRaw);
                if (debounceSec > 0) {
                    const lastWrite = this.cyclicLastSent.get(linkedKnxId) || 0;
                    if (Date.now() - lastWrite < debounceSec * 1000) {
                        return "debounced";
                    }
                }

                if (gaData.native.linkedStateConvert) {
                    try {
                        writeVal = new Function("value", `return ${gaData.native.linkedStateConvert}`)(writeVal);
                    } catch (e) {
                        this.log.warn(`Direct Link convert error for ${gaData.native.address}: ${e.message}`);
                        return "convert error";
                    }
                }

                if (this.linkedWriteIntervalMs > 0) {
                    this.linkedWriteQueue.set(gaData.native.address, {
                        writeVal,
                        dpt: gaData.native.dpt,
                        knxId: linkedKnxId,
                        foreignId: id,
                        mode,
                    });
                    this.log.debug(
                        `Direct Link queued [${mode}]: ${id}=${tools.formatValue(writeVal)} → ${gaData.native.address} (queue=${this.linkedWriteQueue.size})`,
                    );
                    this.startLinkedWriteDrain();
                    return "queued";
                }

                this.log.debug(
                    `Direct Link [${mode}]: ${id} changed to ${JSON.stringify(state.val)}, writing ${tools.formatValue(writeVal)} to GA ${gaData.native.address}`,
                );
                const sendError = this.sendValue(
                    "write",
                    gaData.native.address,
                    writeVal,
                    gaData.native.dpt,
                    `Direct Link ${id}`,
                );
                if (sendError) {
                    return sendError;
                }
                this.trackOutboundWrite(`direct:${mode}`, gaData.native.address);
                this.cyclicLastSent.set(linkedKnxId, Date.now());
                if (this.isForeign) {
                    this.setForeignState(linkedKnxId, { val: writeVal, ack: true });
                } else {
                    this.setState(linkedKnxId, { val: writeVal, ack: true });
                }
            }
            return "linkedState";
        }

        const gaData = this.gaList.getDataById(id);
        if (!gaData?.native?.address) {
            return "not a KNX object";
        }
        if (this.knxConnection == undefined) {
            return "KNX not started";
        }

        if (state.ack) {
            // only continue when application triggered a change without ack flag, filter out reception state changes

            // enable this for system testing:
            // this.interfaceTest(id, state);
            return "ack is set";
        }
        if (!this.connected) {
            this.log.warn("onStateChange: not connected to KNX bus");
            return "not connected to KNX bus";
        }

        const dpt = gaData.native.dpt;
        const ga = gaData.native.address;

        // a read request ignores the value, so it must not be blocked by value validation below
        if (state.c == "GroupValue_Read" || state.q == 0x10) {
            // interface to trigger GrouValue_Read is this object comment or StateQuality 16
            this.log.debug(`Outbound GroupValue_Read to GA ${ga}`);
            try {
                this.watchOutcome(this.knxConnection.read(ga), "read", ga, `Read ${id}`);
                this.trackOutboundWrite("read");
            } catch (e) {
                this.log.warn(`GroupValue_Read failed for ${ga}: ${e.message}`);
            }
            // ack is generated with GroupValue_Response via indication event
            return "read";
        }

        let knxVal = state.val;
        let rawVal;

        this.log.debug(`onStateChange ${id}: val=${JSON.stringify(state.val)} type=${typeof state.val} dpt=${dpt}`);

        // plausibilize against configured datatype
        if (knxVal == null) {
            this.log.warn(`Ignoring null/undefined value for ${id}`);
            return "null value";
        }
        // date DPTs must be checked before "number" because common.type is "number" for dates
        if (tools.isDateDPT(dpt)) {
            // only transform values that knxultimate cannot parse itself
            if (typeof knxVal === "string" && /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(knxVal)) {
                // DD.MM.YYYY → Date
                const [d, m, y] = knxVal.split(".");
                knxVal = new Date(parseInt(y), parseInt(m) - 1, parseInt(d));
            } else if (typeof knxVal === "string" && /^\d+$/.test(knxVal)) {
                // numeric string timestamp → number so knxultimate can use it
                knxVal = Number(knxVal);
            }
            // all other formats (Date objects, ISO strings, time strings like "Sat, 10:27:00")
            // are passed through to knxultimate — the populateAPDU null check catches failures
        } else if (gaData.common?.type == "boolean") {
            knxVal = !!knxVal;
        } else if (gaData.common?.type == "number" || gaData.common?.type == "enum") {
            if (isNaN(Number(knxVal))) {
                this.log.warn(
                    `Value "${knxVal}" (${typeof knxVal}) for ${id} is not a number, DPT ${dpt} expects numeric input`,
                );
            }
            // else take plain value
        } else if (tools.isObjectValueDPT(dpt)) {
            // JSON strings and numeric raw values are converted to objects in sendValue
        } else if (tools.isStringDPT(dpt)) {
            // take plain value
        } else if (tools.isUnknownDPT(dpt)) {
            // write raw buffers for unknown dpts, iterface is a hex value
            // bitlength is the buffers bytelength * 8.
            if (typeof knxVal != "string") {
                this.log.warn(`Expected hex string for unknown DPT ${dpt} on GA ${ga}, got ${typeof knxVal}`);
                return "unsupported datatype";
            }
            rawVal = Buffer.from(knxVal, "hex");
            isRaw = true;
            this.log.info(`Unhandled DPT ${dpt}, assuming raw value`);
        } else {
            // unhandled common.type (e.g. "mixed", "object") — pass through to knxultimate
            this.log.debug(
                `${id}: common.type "${gaData.common?.type}" not explicitly handled for DPT ${dpt}, passing value through`,
            );
        }

        if (gaData.common.write) {
            this.log.debug(
                `Outbound GroupValue_Write to ${ga} value: ${isRaw ? rawVal : JSON.stringify(knxVal)} from ${id} (queue: ${this.knxConnection?.commandQueue?.length || 0})`,
            );
            try {
                if (isRaw) {
                    // KNXUltimate requires bitlength as 3rd parameter
                    const bitlength = rawVal.byteLength * 8;
                    this.watchOutcome(
                        this.knxConnection.writeRaw(ga, rawVal, bitlength),
                        "writeRaw",
                        ga,
                        `Write ${id}`,
                    );
                    this.trackOutboundWrite("raw");
                    return "write raw";
                }
                const sendError = this.sendValue("write", ga, knxVal, dpt, `Write ${id}`);
                if (sendError) {
                    return sendError;
                }
                this.trackOutboundWrite("write");

                // KNX Compat Mode: After write, sync value from linked status GA
                if (this.config.knxCompatMode) {
                    if (gaData.native?.statusGA) {
                        const statusState = this.isForeign
                            ? await this.getForeignStateAsync(gaData.native.statusGA)
                            : await this.getStateAsync(gaData.native.statusGA);
                        if (statusState) {
                            if (this.isForeign) {
                                await this.setForeignStateAsync(id, statusState.val, true);
                            } else {
                                await this.setStateAsync(id, statusState.val, true);
                            }
                        }
                    }
                }

                return "write";
            } catch (e) {
                this.log.error(`Failed to write to ${ga}: ${e.message}`);
                return "write error";
            }
        }
        this.log.warn(`GA ${ga} (${id}) is not writable. Set common.write=true or reimport ETS project.`);
        return "configuration error";
    }

    /**
     * Direct Link: Handle object changes for dynamic linkedState subscription management.
     * Called when GA objects are modified (e.g., linkedState added/removed via admin UI).
     *
     * @param {string} id
     * @param {ioBroker.Object | null | undefined} obj
     */
    async onObjectChange(id, obj) {
        this.log.debug(`onObjectChange: ${id}`);
        const oldData = this.gaList.getDataById(id);
        if (!oldData) {
            this.log.debug(`onObjectChange: ${id} not in gaList, ignoring`);
            return; // not a known GA object
        }

        const oldLinked = oldData.native?.linkedState;
        const newLinked = obj?.native?.linkedState;

        // Always update gaList with latest object data (e.g. linkedStateCyclic, threshold, convert, dpt)
        if (obj) {
            this.gaList.set(id, obj.native.address, obj);
            this.gaList.setDpById(id, this.resolveDptConfig(obj.native.dpt));
        }

        if (oldLinked === newLinked) {
            return;
        }

        // Remove old subscription
        if (oldLinked) {
            await this.unsubscribeForeignStatesAsync(oldLinked);
            delete this.linkedStateMap[oldLinked];
            this.cyclicLastSent.delete(id);
            this.log.info(`Direct Link removed: ${id} ↔ ${oldLinked}`);
        }

        // Add new subscription
        if (newLinked) {
            await this.subscribeForeignStatesAsync(newLinked);
            this.linkedStateMap[newLinked] = id;
            this.log.info(`Direct Link added: ${id} ↔ ${newLinked}`);
        }
    }

    /**
     * Direct Link: Sync linked foreign state values to KNX bus after connection established.
     * Writes are staggered (500 ms apart) so a large set of linked states does not flood
     * the gateway's tunnel buffer immediately on (re)connect.
     */
    async syncLinkedStates() {
        if (!this.knxConnection) {
            return;
        }
        for (const t of this.syncTimeouts || []) {
            clearTimeout(t);
        }
        this.syncTimeouts = [];

        const entries = Object.entries(this.linkedStateMap);
        const candidates = await Promise.all(
            entries.map(async ([foreignId, knxId]) => {
                try {
                    const foreignState = await this.getForeignStateAsync(foreignId);
                    if (foreignState?.val == null) {
                        return null;
                    }
                    const gaData = this.gaList.getDataById(knxId);
                    if (!gaData?.native?.address || !gaData?.native?.dpt) {
                        return null;
                    }
                    let writeVal = foreignState.val;
                    if (gaData.native.linkedStateConvert) {
                        try {
                            writeVal = new Function("value", `return ${gaData.native.linkedStateConvert}`)(writeVal);
                        } catch (e) {
                            this.log.warn(`Direct Link sync convert error for ${gaData.native.address}: ${e.message}`);
                            return null;
                        }
                    }
                    const knxState = await this.getStateAsync(knxId);
                    if (knxState && knxState.val === writeVal) {
                        return null;
                    }
                    return { foreignId, knxId, gaData, writeVal };
                } catch (e) {
                    this.log.warn(`Direct Link sync prepare failed for ${foreignId}: ${e.message}`);
                    return null;
                }
            }),
        );
        const toWrite = candidates.filter(Boolean);
        if (toWrite.length === 0) {
            return;
        }

        // When the coalescing queue is active, route sync writes through it
        // so the global maxSendRate is honored. Otherwise stagger directly.
        if (this.linkedWriteIntervalMs > 0) {
            this.log.debug(`Direct Link sync: ${toWrite.length}/${entries.length} states differ, queued for drain`);
            for (const { foreignId, knxId, gaData, writeVal } of toWrite) {
                this.linkedWriteQueue.set(gaData.native.address, {
                    writeVal,
                    dpt: gaData.native.dpt,
                    knxId,
                    foreignId,
                    mode: "sync",
                });
            }
            this.startLinkedWriteDrain();
            return;
        }

        this.log.debug(`Direct Link sync: ${toWrite.length}/${entries.length} states differ, writing staggered`);

        const SYNC_STAGGER_MS = 500;
        for (let i = 0; i < toWrite.length; i++) {
            const { foreignId, knxId, gaData, writeVal } = toWrite[i];
            const t = setTimeout(() => {
                if (!this.connected || !this.knxConnection) {
                    return;
                }
                if (
                    this.sendValue(
                        "write",
                        gaData.native.address,
                        writeVal,
                        gaData.native.dpt,
                        `Direct Link sync ${foreignId}`,
                    )
                ) {
                    return;
                }
                this.trackOutboundWrite("sync");
                this.cyclicLastSent.set(knxId, Date.now());
                this.log.debug(
                    `Direct Link sync: ${foreignId}=${tools.formatValue(writeVal)} → ${gaData.native.address}`,
                );
            }, i * SYNC_STAGGER_MS);
            this.syncTimeouts.push(t);
        }
    }

    startCyclicSending() {
        this.stopCyclicSending();
        const CHECK_INTERVAL_MS = 30 * 1000;

        this.cyclicTimer = setInterval(async () => {
            if (!this.connected || !this.knxConnection) {
                return;
            }

            const now = Date.now();
            const toSend = [];

            for (const [foreignId, knxId] of Object.entries(this.linkedStateMap)) {
                const gaData = this.gaList.getDataById(knxId);
                if (!gaData?.native?.linkedStateCyclic || gaData.native.linkedStateCyclic <= 0) {
                    continue;
                }
                const mode = gaData.native.linkedStateMode || "direct";
                if (mode !== "direct") {
                    continue;
                }
                const intervalMs = gaData.native.linkedStateCyclic * 60 * 1000;
                const lastSent = this.cyclicLastSent.get(knxId) || 0;
                if (now - lastSent >= intervalMs) {
                    toSend.push({ foreignId, knxId, gaData });
                }
            }

            for (const t of this.cyclicTimeouts) {
                clearTimeout(t);
            }
            this.cyclicTimeouts = [];
            for (let i = 0; i < toSend.length; i++) {
                const { foreignId, knxId, gaData } = toSend[i];
                const t = setTimeout(async () => {
                    if (!this.connected || !this.knxConnection) {
                        return;
                    }
                    try {
                        const foreignState = await this.getForeignStateAsync(foreignId);
                        if (foreignState?.val == null) {
                            return;
                        }
                        let writeVal = foreignState.val;
                        if (gaData.native.linkedStateConvert) {
                            try {
                                writeVal = new Function("value", `return ${gaData.native.linkedStateConvert}`)(
                                    writeVal,
                                );
                            } catch (e) {
                                this.log.warn(`Cyclic send convert error for ${gaData.native.address}: ${e.message}`);
                                return;
                            }
                        }
                        if (
                            this.sendValue(
                                "write",
                                gaData.native.address,
                                writeVal,
                                gaData.native.dpt,
                                `Cyclic send ${foreignId}`,
                            )
                        ) {
                            return;
                        }
                        this.trackOutboundWrite("cyclic");
                        this.cyclicLastSent.set(knxId, Date.now());
                        this.log.debug(
                            `Cyclic send: ${foreignId}=${tools.formatValue(writeVal)} → ${gaData.native.address}`,
                        );
                    } catch (e) {
                        this.log.warn(`Cyclic send failed for ${gaData.native.address}: ${e.message}`);
                    }
                }, i * 200);
                this.cyclicTimeouts.push(t);
            }
        }, CHECK_INTERVAL_MS);
    }

    stopCyclicSending() {
        if (this.cyclicTimer) {
            clearInterval(this.cyclicTimer);
            this.cyclicTimer = undefined;
        }
        for (const t of this.cyclicTimeouts) {
            clearTimeout(t);
        }
        this.cyclicTimeouts = [];
    }

    /**
     * Periodic health check on the KNXUltimate send queue. Detects the case where
     * outbound writes silently stop being processed (gateway lost tunnel state,
     * stuck queueLock, missing TUNNELING_ACK that never resets clearToSend, etc.).
     * Logs INFO snapshot every 60s; escalates to ERROR after 120s of stuck state.
     */
    startQueueHealthMonitor() {
        this.stopQueueHealthMonitor();
        this.queueStuckSinceMs = 0;
        this.queueLastSeq = undefined;
        this.queueLastInFlightSeq = undefined;
        this.queueLastQueueLen = undefined;
        this.queueHealthTimer = setInterval(() => {
            try {
                if (!this.knxConnection || !this.connected) {
                    return;
                }
                const c = this.knxConnection;
                const clearToSend = c.clearToSend;
                const queueLen = Array.isArray(c.commandQueue) ? c.commandQueue.length : -1;
                const channelID = c.channelID;
                let seqNum;
                let inFlightSeq;
                try {
                    seqNum = typeof c.getSeqNumber === "function" ? c.getSeqNumber() : undefined;
                    inFlightSeq =
                        typeof c.getCurrentItemHandledByTheQueue === "function"
                            ? c.getCurrentItemHandledByTheQueue()
                            : undefined;
                } catch {
                    /* accessor missing on older versions */
                }
                const stuck = clearToSend === false && queueLen > 0;
                const seqFrozen =
                    this.queueLastSeq !== undefined &&
                    this.queueLastSeq === seqNum &&
                    this.queueLastInFlightSeq === inFlightSeq &&
                    this.queueLastQueueLen === queueLen;
                this.queueLastSeq = seqNum;
                this.queueLastInFlightSeq = inFlightSeq;
                this.queueLastQueueLen = queueLen;

                const detail = `clearToSend=${clearToSend} queueLen=${queueLen} channelID=${channelID} sendSeq=${seqNum} inFlightSeq=${inFlightSeq}`;
                if (stuck) {
                    if (this.queueStuckSinceMs === 0) {
                        this.queueStuckSinceMs = Date.now();
                        this.probeConnection("KNX send queue stuck");
                    }
                    const stuckSec = Math.round((Date.now() - this.queueStuckSinceMs) / 1000);
                    if (stuckSec >= 120) {
                        this.log.error(
                            `KNX queue stuck for ${stuckSec}s: ${detail}${seqFrozen ? " (sequence counter frozen)" : ""}. Outbound writes are not being processed. Restart adapter or check gateway/network.`,
                        );
                    } else {
                        this.log.warn(`KNX queue health: ${detail} stuckSince=${stuckSec}s`);
                    }
                } else {
                    if (this.queueStuckSinceMs !== 0) {
                        const wasStuckSec = Math.round((Date.now() - this.queueStuckSinceMs) / 1000);
                        this.log.info(`KNX queue recovered after ${wasStuckSec}s. ${detail}`);
                        this.queueStuckSinceMs = 0;
                    } else {
                        this.log.debug(`KNX queue health: ${detail}`);
                    }
                }
            } catch (e) {
                this.log.debug(`Queue health check error: ${e.message}`);
            }
        }, 60 * 1000);
    }

    stopQueueHealthMonitor() {
        if (this.queueHealthTimer) {
            clearInterval(this.queueHealthTimer);
            this.queueHealthTimer = undefined;
        }
        this.queueStuckSinceMs = 0;
    }

    startLinkedWriteDrain() {
        if (this.linkedWriteDrainTimer || this.linkedWriteIntervalMs <= 0) {
            return;
        }
        this.linkedDrainIdleTicks = 0;
        this.linkedWriteDrainTimer = setInterval(() => {
            if (!this.linkedWriteQueue.size) {
                this.stopLinkedWriteDrain();
                return;
            }
            if (!this.knxConnection || !this.connected) {
                this.linkedDrainIdleTicks++;
                if (this.linkedDrainIdleTicks >= 20) {
                    this.log.debug("Direct Link drain stopped: connection unavailable for 20 ticks");
                    this.stopLinkedWriteDrain();
                }
                return;
            }
            this.linkedDrainIdleTicks = 0;
            const firstKey = this.linkedWriteQueue.keys().next().value;
            const entry = this.linkedWriteQueue.get(firstKey);
            this.linkedWriteQueue.delete(firstKey);
            if (this.sendValue("write", firstKey, entry.writeVal, entry.dpt, `Direct Link drain ${entry.foreignId}`)) {
                return;
            }
            this.trackOutboundWrite(`queue:${entry.mode}`);
            this.cyclicLastSent.set(entry.knxId, Date.now());
            this.log.debug(
                `Direct Link drained [${entry.mode}]: ${firstKey}=${tools.formatValue(entry.writeVal)} (queue=${this.linkedWriteQueue.size})`,
            );
            try {
                if (this.isForeign) {
                    this.setForeignState(entry.knxId, { val: entry.writeVal, ack: true });
                } else {
                    this.setState(entry.knxId, { val: entry.writeVal, ack: true });
                }
            } catch (e) {
                this.log.debug(`Direct Link drain state update failed for ${entry.knxId}: ${e.message}`);
            }
        }, this.linkedWriteIntervalMs);
    }

    stopLinkedWriteDrain() {
        if (this.linkedWriteDrainTimer) {
            clearInterval(this.linkedWriteDrainTimer);
            this.linkedWriteDrainTimer = undefined;
        }
    }

    /**
     * @param {string} dpt
     * @returns {import("knxultimate/build/dptlib").DatapointConfig | null} null for an unknown DPT (raw mode)
     */
    resolveDptConfig(dpt) {
        try {
            return dptlib.resolve(dpt);
        } catch {
            return null;
        }
    }

    /**
     * Decodes a received value. Unknown DPTs and values that cannot be decoded are stored as hex,
     * the format a raw write expects.
     *
     * @param {string} ga
     * @param {Buffer} rawData
     * @param {import("knxultimate/build/dptlib").DatapointConfig | null} dptConfig null for an unknown DPT
     * @param {string} dpt
     * @returns {ioBroker.StateValue} the state value
     */
    decodeValue(ga, rawData, dptConfig, dpt) {
        if (!dptConfig) {
            return rawData.toString("hex");
        }
        try {
            const jsValue = dptlib.fromBuffer(rawData, dptConfig);
            if (jsValue == null) {
                this.log.warn(
                    `Could not decode GA ${ga} (${dpt}), raw=[${rawData.toString("hex")}]. Check DPT configuration in ETS (buffer length mismatch?).`,
                );
                return rawData.toString("hex");
            }
            if (typeof jsValue === "bigint") {
                return jsValue.toString();
            }
            return tools.isStringDPT(dpt) ? jsValue : this.convertType(jsValue);
        } catch (e) {
            this.log.warn(`Decode error for GA ${ga} (${dpt}): ${e.message}`);
            return rawData.toString("hex");
        }
    }

    /**
     * Prepare a value for its DPT and hand it to knxultimate. Nothing is sent when the value
     * cannot be prepared or encoded, or when the send call throws.
     *
     * @param {"write" | "respond"} service
     * @param {string} ga
     * @param {unknown} val
     * @param {string} dpt
     * @param {string} label prefix for log messages
     * @returns {string | null} null when sent, otherwise the reason
     */
    sendValue(service, ga, val, dpt, label) {
        try {
            const prepared = tools.prepareSendValue(val, dpt);
            if (prepared.error) {
                this.log.warn(`${label}: ${prepared.message} for GA ${ga} (DPT ${dpt}), not sent`);
                return prepared.error;
            }
            this.watchOutcome(this.knxConnection[service](ga, prepared.value, dpt), service, ga, label);
        } catch (e) {
            this.log.error(`${label}: ${service} to ${ga} failed: ${e.message || e}`);
            return `${service} error`;
        }
        return null;
    }

    /**
     * Reports telegrams the KNX interface did not confirm. A negative confirmation means the
     * telegram did not reach the bus (warn); after a timeout it may still have (info).
     * Transport failures and disconnects reject all pending telegrams at once and are reported
     * by the connection handling, so they are only logged at debug level.
     *
     * @param {Promise<void> | undefined} outcome result of a knxultimate send call
     * @param {string} service write, respond, read or writeRaw
     * @param {string} ga group address
     * @param {string} label prefix for log messages
     */
    watchOutcome(outcome, service, ga, label) {
        if (typeof outcome?.catch !== "function") {
            return;
        }
        outcome.catch(e => {
            const msg = e?.message || String(e);
            const telegramError = e?.name === "ConfirmationError" || e?.name === "RequestTimeoutError";
            if (!telegramError || this.stopping || !this.knxConnection?.isConnected?.()) {
                this.log.debug(`${label}: ${service} to ${ga} not confirmed: ${msg}`);
                return;
            }
            const entry = this.unconfirmedByGa.get(ga) || { count: 0, reportedAt: 0 };
            entry.count++;
            this.unconfirmedByGa.set(ga, entry);
            const now = Date.now();
            if (now - entry.reportedAt >= 60000) {
                entry.reportedAt = now;
                const level = e.name === "ConfirmationError" ? "warn" : "info";
                this.log[level](
                    `${label}: ${service} to ${ga} not confirmed by the KNX interface (${entry.count}x since connect): ${msg}`,
                );
            } else {
                this.log.debug(`${label}: ${service} to ${ga} not confirmed (${entry.count}x since connect): ${msg}`);
            }
            if (e.name === "RequestTimeoutError") {
                this.probeConnection("No L_Data.con received");
            }
        });
    }

    /**
     * Asks the gateway for the tunnel state right away instead of waiting for the next heartbeat.
     * Each call restarts the heartbeat and its failure count, so it runs at most every 5 minutes,
     * well above the time the heartbeat needs to detect a dead connection.
     *
     * @param {string} reason log text
     */
    probeConnection(reason) {
        const now = Date.now();
        if (now - this.lastConnectionProbe < 300000 || !this.knxConnection?.checkConnection?.()) {
            return;
        }
        this.lastConnectionProbe = now;
        this.log.info(`${reason}, checking the KNX connection`);
    }

    trackOutboundWrite(mode, ga) {
        const now = Date.now();
        this.outboundWriteLog.push({ ts: now, mode, ga });
        const cutoff = now - 60000;
        while (this.outboundWriteLog.length && this.outboundWriteLog[0].ts < cutoff) {
            this.outboundWriteLog.shift();
        }
    }

    logRecentWriteBurst(reason) {
        if (!this.outboundWriteLog.length) {
            return;
        }
        const now = Date.now();
        const buckets = new Array(10).fill(0);
        const totals10 = {};
        const totals60 = {};
        let total10 = 0;
        let total60 = 0;
        for (const { ts, mode } of this.outboundWriteLog) {
            const ageMs = now - ts;
            totals60[mode] = (totals60[mode] || 0) + 1;
            total60++;
            if (ageMs < 10000) {
                buckets[Math.min(9, Math.floor(ageMs / 1000))]++;
                totals10[mode] = (totals10[mode] || 0) + 1;
                total10++;
            }
        }
        const peakPerSec = Math.max(...buckets);

        // Plain-language labels for the internal mode tags.
        const labels = {
            "direct:write": "Direct Link",
            "direct:notify": "Direct Link (Notify)",
            sync: "Sync",
            cyclic: "Cyclic Send",
            autoread: "Autoread",
            read: "Read-Requests",
            raw: "Raw Write",
            write: "Write",
            "queue:direct:write": "Direct Link (Queue)",
            "queue:sync": "Sync (Queue)",
            "queue:cyclic": "Cyclic (Queue)",
        };
        const fmt = t =>
            Object.entries(t)
                .sort((a, b) => b[1] - a[1])
                .map(([m, c]) => `${labels[m] || m}: ${c}`)
                .join(", ");

        this.log.warn(`Verbindung verloren: ${reason}`);
        this.log.warn(`Telegramme in letzter Minute: ${total60} (${fmt(totals60)})`);
        this.log.warn(`Telegramme in letzten 10s: ${total10} (${fmt(totals10)}) — Spitze ${peakPerSec}/s`);

        // Action-oriented recommendations based on what was happening at disconnect time.
        const recs = [];
        const writeModes = Object.keys(totals60).filter(m => m !== "read" && m !== "autoread");
        const writeCount60 = writeModes.reduce((a, m) => a + (totals60[m] || 0), 0);
        const currentRate = Number(this.config.maxSendRate) || 0;

        if (totals60.autoread || this.autoreadTimer) {
            recs.push(
                `Autoread war aktiv (${totals60.autoread || 0} Reads in 60s). Empfehlung: Autoread deaktivieren (Settings → Autoread on startup).`,
            );
        }
        if (writeCount60 > 0 && currentRate === 0) {
            recs.push(
                `Direct Link Schreibrate ist unbegrenzt (${writeCount60} Writes in 60s). Empfehlung: "Max Direct Link send rate" auf 2 setzen bzw. langsam erhöhen.`,
            );
        } else if (writeCount60 > 0 && currentRate > 2) {
            recs.push(
                `Direct Link Schreibrate ist ${currentRate} tel/s (${writeCount60} Writes in 60s). Empfehlung: "Max Direct Link send rate" auf 2 absenken.`,
            );
        } else if (currentRate === 0) {
            recs.push(
                'Hinweis: "Max Direct Link send rate" ist deaktiviert. Falls Disconnects häufiger auftreten, einen Wert (z.B. 2 tel/s) setzen.',
            );
        }
        if (/MDT|SCN-IP/i.test(this.config.deviceName || "") && !this.waitForAck) {
            recs.push('MDT-Gateway erkannt aber "Wait for ACK" deaktiviert. Empfehlung: "Wait for ACK" aktivieren.');
        }

        // If one GA caused all (or most) ACK timeouts, it's likely a dead/unresponsive device.
        if (this.ackTimeoutByGa.size > 0) {
            const sorted = [...this.ackTimeoutByGa.entries()].sort((a, b) => b[1] - a[1]);
            const [topGa, topCount] = sorted[0];
            const totalAckTimeouts = sorted.reduce((s, [, n]) => s + n, 0);
            const dominated = topCount >= totalAckTimeouts * 0.7;
            if (dominated && topCount >= 2) {
                const ids = this.gaList.getIdsByGa(topGa);
                const idHint = ids.length ? ` (${ids[0]})` : "";
                recs.push(
                    `GA ${topGa}${idHint} hat ${topCount} von ${totalAckTimeouts} ACK-Timeouts verursacht. Das Gerät an dieser GA antwortet nicht auf den Bus. Prüfen: ETS-Group-Monitor → Write auf ${topGa} → kommt L_DATA.con zurück? Falls nicht: Gerät offline oder defekt. Bis zur Behebung: Protokoll auf Multicast/Routing umstellen oder waitForAck deaktivieren.`,
                );
            } else if (totalAckTimeouts >= 2) {
                const gaList = sorted
                    .slice(0, 3)
                    .map(([ga, n]) => `${ga}×${n}`)
                    .join(", ");
                recs.push(
                    `${totalAckTimeouts} ACK-Timeouts auf GAs: ${gaList}. Gerät(e) antworten nicht auf den Bus. ETS-Group-Monitor prüfen.`,
                );
            }
        }

        if (this.unconfirmedByGa.size > 0) {
            const gaList = [...this.unconfirmedByGa.entries()]
                .sort((a, b) => b[1].count - a[1].count)
                .slice(0, 3)
                .map(([ga, { count }]) => `${ga}×${count}`)
                .join(", ");
            recs.push(`Telegramme ohne Bestätigung der KNX-Schnittstelle (L_Data.con) auf GAs: ${gaList}.`);
        }

        for (const r of recs) {
            this.log.warn(r);
        }
    }

    // Reconnect schedule: first 3 attempts after 10 s each, then unbounded retry
    // every 30 s. The adapter never gives up on its own — long outages (LTE down,
    // WireGuard down, gateway power-cycle) recover automatically once the path is
    // back, no external watchdog script needed.
    static reconnectInitialDelays = [10, 10, 10];
    static reconnectFollowUpDelay = 30;

    scheduleReconnect() {
        if (this.stopping) {
            return;
        }
        // Drop any stale handle so concurrent paths (error event + disconnected event)
        // see a consistent "no pending timer" state. The timer below replaces it.
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
        const initial = openknx.reconnectInitialDelays;
        const delay =
            this.reconnectCount < initial.length ? initial[this.reconnectCount] : openknx.reconnectFollowUpDelay;
        this.reconnectCount++;
        const label =
            this.reconnectCount <= initial.length
                ? `${this.reconnectCount}/${initial.length}`
                : `${this.reconnectCount} (follow-up)`;
        this.log.info(`Reconnect attempt ${label} in ${delay}s...`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            try {
                this.startKnxStack();
            } catch (e) {
                this.log.error(`Reconnect failed: ${e.message || e}`);
                this.scheduleReconnect();
            }
        }, delay * 1000);
    }

    startKnxStack() {
        // Clean up previous connection (reconnect case)
        if (this.knxConnection) {
            this.knxConnection.removeAllListeners();
            this.knxConnection.Disconnect().catch(() => {
                // ignore - old connection may already be in broken state
            });
            this.knxConnection = undefined;
        }

        // Determine protocol - KNX Secure requires TunnelTCP or Multicast
        let hostProtocol = this.config.hostProtocol || "TunnelUDP";
        if (this.config.isSecureKNXEnabled && hostProtocol === "TunnelUDP") {
            this.log.warn("KNX Secure requires TunnelTCP or Multicast. Switching from TunnelUDP to TunnelTCP.");
            hostProtocol = "TunnelTCP";
        }

        // Multicast requires specific IP address and physAddr
        let ipAddr = this.config.gwip;
        if (hostProtocol === "Multicast") {
            ipAddr = "224.0.23.12"; // KNX multicast address
            if (!this.config.eibadr || this.config.eibadr === "0.0.0") {
                this.log.warn(
                    "Multicast mode requires a valid physical KNX address (physAddr). Please configure eibadr.",
                );
            }
        }

        // KNXUltimate "interface" option expects an OS name (e.g. "eth0"), config stores an IP
        let ifaceName = "";
        let ifaceMatchedIp = "";
        if (this.config.localInterface) {
            const interfaces = require("node:os").networkInterfaces();
            for (const [name, addrs] of Object.entries(interfaces)) {
                if (addrs && addrs.some(a => a.address === this.config.localInterface)) {
                    ifaceName = name;
                    ifaceMatchedIp = this.config.localInterface;
                    break;
                }
            }
            if (!ifaceName) {
                this.log.warn(
                    `Configured local interface IP ${this.config.localInterface} not found on this system. Using auto-detection.`,
                );
            }
        }

        // Log network setup so users can diagnose UDP connect issues. The previous knx
        // library bound UDP to INADDR_ANY (any interface). knxultimate binds explicitly
        // to localIPAddress, derived from the chosen network interface — wrong selection
        // on multi-homed hosts (Docker, VPN, multiple NICs) is the most common cause of
        // "v0.7 worked, v1.x doesn't" reports.
        const allIfs = require("node:os").networkInterfaces();
        const ipv4Candidates = [];
        for (const [name, addrs] of Object.entries(allIfs)) {
            if (!addrs) {
                continue;
            }
            for (const a of addrs) {
                if (a.family === "IPv4" && !a.internal) {
                    ipv4Candidates.push(`${name}=${a.address}`);
                }
            }
        }
        if (ifaceName) {
            this.log.info(
                `Network: protocol=${hostProtocol}, interface=${ifaceName} (${ifaceMatchedIp}) [user-selected], gateway=${ipAddr}:${this.config.gwipport}`,
            );
        } else {
            this.log.info(
                `Network: protocol=${hostProtocol}, interface=auto, gateway=${ipAddr}:${this.config.gwipport}. Available IPv4: [${ipv4Candidates.join(", ")}]. If connect fails on UDP, set "Local IPv4 network interface" explicitly in adapter settings.`,
            );
        }

        const isTunnel = hostProtocol === "TunnelUDP" || hostProtocol === "TunnelTCP";
        const knxOptions = {
            hostProtocol,
            ipAddr,
            ipPort: this.config.gwipport,
            // A tunnel sends with the address the gateway assigned to it (empty = adopt it from the
            // connect response). Some interfaces confirm a frame with another source address
            // only as L_Data.ind, never as L_Data.con.
            physAddr: isTunnel ? "" : this.config.eibadr || "0.0.0",
            interface: ifaceName,
            KNXQueueSendIntervalMilliseconds: this.effectiveSendInterval,
            // https://github.com/Supergiovane/node-red-contrib-knx-ultimate/issues/78
            // waitForAck=true (recommended for MDT SCN-IP100.x) enables ACK-based
            // flow control to prevent tunnel disconnects under sustained load.
            suppress_ack_ldatareq: !this.waitForAck,
            // Forward adapter log level to knxultimate. Read from ioBroker's logger
            // config (this.log.level may be unset on the adapter instance itself).
            loglevel: this._knxultimateLogLevel(),
        };

        // KNX Secure options
        if (this.config.isSecureKNXEnabled) {
            // Validate that at least one complete authentication source is configured.
            // Without this, knxultimate later throws an opaque TypeError ("key argument must be ...
            // Received undefined") deep inside secureBuildSessionAuthenticate, which is hard to
            // diagnose. Fail fast with a clear message and abort the connection setup.
            const hasKeyring = !!(this.config.knxKeysContent && this.config.knxKeysPassword);
            const hasManualPassword = !!this.config.tunnelUserPassword;
            if (!hasKeyring && !hasManualPassword) {
                const missing = [];
                if (!this.config.knxKeysContent) {
                    missing.push("Keyfile content");
                }
                if (!this.config.knxKeysPassword) {
                    missing.push("Keyfile password");
                }
                this.log.error(
                    `KNX Secure is enabled but no authentication credentials are configured. ` +
                        `Provide either (a) Keyfile content + Keyfile password (export .knxkeys from ETS), ` +
                        `or (b) Tunnel User Password. Missing for keyring auth: ${missing.join(", ")}. ` +
                        `Disable KNX Secure in adapter settings if your gateway does not require it.`,
                );
                return;
            }

            knxOptions.isSecureKNXEnabled = true;

            // Build secureTunnelConfig
            const secureTunnelConfig = {};

            // Keyring-based authentication
            if (this.config.knxKeysContent) {
                secureTunnelConfig.knxkeys_buffer = Buffer.from(this.config.knxKeysContent, "utf8");
            }
            if (this.config.knxKeysPassword) {
                secureTunnelConfig.knxkeys_password = this.config.knxKeysPassword;
            }

            // Optional tunnel interface address (auto-select if empty)
            if (this.config.tunnelInterfaceAddress) {
                secureTunnelConfig.tunnelInterfaceIndividualAddress = this.config.tunnelInterfaceAddress;
            }

            // Alternative: manual tunnel password (without keyring)
            if (this.config.tunnelUserPassword) {
                secureTunnelConfig.tunnelUserPassword = this.config.tunnelUserPassword;
            }
            if (this.config.tunnelUserId) {
                secureTunnelConfig.tunnelUserId = parseInt(this.config.tunnelUserId, 10) || 2;
            }
            // Device authentication password (Backbone-Key from ETS).
            // knxultimate >=6.0 uses this to verify the SESSION_RESPONSE MAC in manual
            // (no-keyring) mode. If a keyring is provided, this value is extracted
            // from it automatically. Without it in manual mode, the handshake is
            // downgraded (MAC not verified) and knxultimate logs a warning.
            if (this.config.deviceAuthPassword) {
                secureTunnelConfig.deviceAuthenticationPassword = this.config.deviceAuthPassword;
            } else if (!hasKeyring && hasManualPassword) {
                this.log.warn(
                    "KNX Secure in manual mode without device authentication password (Backbone-Key). " +
                        "The SESSION_RESPONSE MAC will not be verified — the connection is possible but not " +
                        "fully authenticated (knxultimate >=6.0). Add the Backbone-Key from ETS as " +
                        '"Device Authentication Password" in adapter settings, or use a keyfile instead.',
                );
            }

            if (Object.keys(secureTunnelConfig).length > 0) {
                knxOptions.secureTunnelConfig = secureTunnelConfig;
            }

            this.log.info("KNX Secure enabled");
        }

        // Create KNXUltimate client
        this.knxConnection = new KNXClient(knxOptions);

        // Event: connected
        this.knxConnection.on(KNXClientEvents.connected, () => {
            const chId = this.knxConnection?.channelID;
            const pa = this.knxConnection?.physAddr ? this.knxConnection.physAddr.toString() : "";
            // Surface the IP knxultimate actually bound the UDP socket to. With auto-detect this
            // is the heuristic's pick; users on multi-homed hosts can verify it matches the LAN
            // their gateway is on.
            const boundIp =
                this.knxConnection?._options?.localIPAddress || this.knxConnection?._options?.localSocketAddress || "";
            this.log.info(`Connected! channelID=${chId} physAddr=${pa}${boundIp ? ` (bound to ${boundIp})` : ""}`);
            const configuredPa = this.config.eibadr;
            if (isTunnel && configuredPa && configuredPa !== "0.0.0" && configuredPa !== pa) {
                this.log.info(
                    `Physical KNX address ${configuredPa} is not used for tunnelling, the gateway assigned ${pa} to this tunnel`,
                );
            }
            this.log.info(
                `Active settings: waitForAck=${this.waitForAck}, maxSendRate=${Number(this.config.maxSendRate) || 0} tel/s, sendInterval=${this.effectiveSendInterval}ms, autoread=${!!this.config.autoreadEnabled}`,
            );
            this.ackTimeoutByGa.clear();
            this.unconfirmedByGa.clear();
            this.lastConnectionProbe = 0;
            this.setState("info.messagecount", 0, true);

            // MDT IP-Router/Interface compatibility check: warn when settings are
            // likely to cause tunnel disconnects under sustained load.
            if (/MDT|SCN-IP/i.test(this.config.deviceName || "")) {
                const recommendations = [];
                if (!this.waitForAck) {
                    recommendations.push("waitForAck=true");
                }
                if (this.linkedWriteIntervalMs <= 0) {
                    recommendations.push("maxSendRate=2");
                }
                if (this.config.autoreadEnabled) {
                    recommendations.push("autoread disabled");
                }
                if (recommendations.length > 0) {
                    this.log.warn(
                        `MDT gateway detected (${this.config.deviceName}). Recommended settings to avoid tunnel disconnects: ${recommendations.join(", ")}.`,
                    );
                }
            }

            // Phase 1: resolve DPT configs (synchronous, immediate)
            let cnt_withDPT = 0;
            const autoreadGAs = [];
            if (!this.autoreaddone) {
                this.log.info("Resolving DPT configs...");
                for (const key of this.gaList) {
                    try {
                        const data = this.gaList.getDataById(key);
                        this.gaList.setDpById(key, this.resolveDptConfig(data.native.dpt));

                        if (data.native.autoread && this.config.autoreadEnabled) {
                            autoreadGAs.push(data.native.address);
                        }
                        cnt_withDPT++;
                    } catch (e) {
                        this.log.error(`Could not create DPT config for ${key}: ${e}`);
                    }
                }
                this.autoreaddone = true;
                this.countObjectsNotification(cnt_withDPT);

                // Warn about large DPTs with answer_groupValueResponse enabled
                const largeDptResponders = [];
                for (const key of this.gaList) {
                    const data = this.gaList.getDataById(key);
                    if (data.native.answer_groupValueResponse && data.native.dpt) {
                        const dptUpper = data.native.dpt.toUpperCase();
                        if (
                            dptUpper.startsWith("DPT16") ||
                            dptUpper.startsWith("DPT14") ||
                            dptUpper.startsWith("DPT13") ||
                            dptUpper.startsWith("DPT12")
                        ) {
                            largeDptResponders.push(`${data.native.address} (${data.native.dpt})`);
                        }
                    }
                }
                if (largeDptResponders.length > 0) {
                    this.log.info(
                        `${largeDptResponders.length} large DPT objects (DPT12-16) with answer_groupValueResponse enabled detected. ` +
                            `These consume significant bus time (~65ms each). Consider disabling answer_groupValueResponse on these GAs ` +
                            `if a physical device already responds or if the value is sent via GroupValue_Write on change.`,
                    );
                }

                // Phase 2: send autoread requests (asynchronous, non-blocking)
                if (autoreadGAs.length > 0) {
                    // use realistic per-telegram time so queue stays empty between reads
                    const autoreadInterval = Math.max(this.config.sendInterval || 25, 200);
                    const estimatedSec = Math.ceil((autoreadGAs.length * autoreadInterval) / 1000);
                    const estimatedTime =
                        estimatedSec >= 60
                            ? `${Math.floor(estimatedSec / 60)}m${estimatedSec % 60 ? ` ${estimatedSec % 60}s` : ""}`
                            : `${estimatedSec}s`;
                    this.log.info(
                        `Autoread on startup: ${autoreadGAs.length} read requests, ${cnt_withDPT} DPT configs resolved, estimated ~${estimatedTime} (${autoreadInterval}ms interval). Write commands may be delayed during this period.`,
                    );
                    let i = 0;
                    this.autoreadTimer = setInterval(() => {
                        if (i >= autoreadGAs.length || !this.knxConnection) {
                            clearInterval(this.autoreadTimer);
                            this.autoreadTimer = null;
                            this.log.info(`Autoread on startup finished: ${i} of ${autoreadGAs.length} requests sent`);
                            return;
                        }
                        try {
                            this.watchOutcome(
                                this.knxConnection.read(autoreadGAs[i]),
                                "read",
                                autoreadGAs[i],
                                "Autoread",
                            );
                            this.trackOutboundWrite("autoread");
                            this.log.debug(`Autoread GroupValueRead sent ${autoreadGAs[i]}`);
                        } catch (e) {
                            this.log.warn(`Autoread failed for ${autoreadGAs[i]}: ${e.message}`);
                        }
                        i++;
                    }, autoreadInterval);
                } else {
                    this.log.info(`DPT configs resolved: ${cnt_withDPT}, autoread disabled or no GAs marked`);
                }
            }
            this.connected = true;
            this.reconnectCount = 0;
            this.setState("info.connection", this.connected, true);

            // Direct Link: Sync linked foreign state values to KNX bus
            this.syncLinkedStates();
            this.startCyclicSending();
            this.startQueueHealthMonitor();
        });

        // Event: disconnected
        this.knxConnection.on(KNXClientEvents.disconnected, reason => {
            if (this.connected) {
                this.log.error(`Connection lost: ${reason}`);
                this.logRecentWriteBurst(reason);
            }
            this.connected = false;
            this.setState("info.connection", this.connected, true);
            this.setState("info.busload", 0, true);
            this.stopCyclicSending();
            this.stopQueueHealthMonitor();
            this.stopLinkedWriteDrain();
            this.linkedWriteQueue.clear();
            // Idempotent reschedule: if the error event already queued a reconnect
            // for the same incident, skip — otherwise reconnectCount would double-
            // increment and the user-facing N/3 numbering loses meaning.
            if (!this.reconnectTimer) {
                this.scheduleReconnect();
            }
        });

        // Event: error
        // Event: error
        // KNXnet/IP CONNECT_RESPONSE status codes (per KNXnet/IP spec, values mirrored from
        // xknx/xknx/knxip/error_code.py). knxultimate surfaces them as "Connect response error N"
        // with N in decimal. Map known codes to their official name + standard meaning so users
        // get the documented error instead of a stack trace.
        const knxErrorCodes = {
            0x00: ["E_NO_ERROR", "Connection accepted (no error)."],
            0x01: ["E_HOST_PROTOCOL_TYPE", "The requested host protocol type is not supported."],
            0x02: ["E_VERSION_NOT_SUPPORTED", "The requested protocol version is not supported."],
            0x04: ["E_SEQUENCE_NUMBER", "The received sequence number is out of order."],
            0x0f: ["E_ERROR", "Generic error."],
            0x21: ["E_CONNECTION_ID", "No active data connection with the specified ID found."],
            0x22: ["E_CONNECTION_TYPE", "The requested connection type is not supported."],
            0x23: ["E_CONNECTION_OPTION", "One or more requested connection options are not supported."],
            0x24: ["E_NO_MORE_CONNECTIONS", "Server has reached its maximum number of concurrent data connections."],
            0x25: ["E_NO_MORE_UNIQUE_CONNECTIONS", "Requested individual address is already in use multiple times."],
            0x26: ["E_DATA_CONNECTION", "Server detected an error in the data connection with the specified ID."],
            0x27: [
                "E_KNX_CONNECTION",
                "Server detected an error in the KNX subnetwork connection with the specified ID.",
            ],
            0x28: ["E_AUTHORISATION_ERROR", "Authorisation error."],
            0x29: ["E_TUNNELLING_LAYER", "The requested tunnelling layer is not supported."],
            0x2d: ["E_NO_TUNNELLING_ADDRESS", "No tunnelling address available."],
            0x2e: ["E_CONNECTION_IN_USE", "Connection already in use."],
        };
        this.knxConnection.on(KNXClientEvents.error, err => {
            const msg = err?.message || String(err);
            const m = msg.match(/Connect response error (\d+)/i);
            if (m) {
                const code = parseInt(m[1], 10);
                const entry = knxErrorCodes[code];
                if (entry) {
                    this.log.error(
                        `KNX gateway rejected CONNECT_REQUEST: ${entry[0]} (status 0x${code.toString(16).padStart(2, "0")}). ${entry[1]}`,
                    );
                    return;
                }
            }
            this.log.warn(msg);
            // Any error that left knxultimate in a non-CONNECTED internal state means
            // we'll never see traffic again on this socket. The `disconnected` event is
            // not always emitted (Connect timeout, dead heartbeat on TCP — see knxultimate
            // closeSocket() bug). Single source of truth: knxConnection.isConnected().
            // If the lib says it's not connected and we have no reconnect pending, we
            // start one ourselves and reconcile our adapter-side state.
            if (!this.knxConnection?.isConnected?.() && !this.reconnectTimer && !this.stopping) {
                if (this.connected) {
                    this.connected = false;
                    this.setState("info.connection", false, true);
                    this.setState("info.busload", 0, true);
                    this.stopCyclicSending();
                    this.stopQueueHealthMonitor();
                    this.stopLinkedWriteDrain();
                    this.linkedWriteQueue.clear();
                }
                this.scheduleReconnect();
            }
        });

        // Event: ackReceived - fires for both transport-level success (ack=true) and timeout (ack=false)
        this.knxConnection.on(KNXClientEvents.ackReceived, (packet, ack) => {
            const dest = packet?.cEMIMessage?.dstAddress?.toString?.();
            const seq = packet?.seqCounter;
            if (ack) {
                // Gateway acknowledged the TUNNELLING_REQUEST at the IP layer.
                // This does NOT confirm bus delivery — that's L_DATA_CON.
                this.log.debug(`Gateway TUNNELING_ACK received seqCounter=${seq}${dest ? ` (last GA=${dest})` : ""}`);
                return;
            }
            // ack=false means KNXUltimate gave up after retransmits without seeing an ACK.
            // This is a transport-level failure: the IP gateway did not reply, regardless of bus state.
            if (dest) {
                this.ackTimeoutByGa.set(dest, (this.ackTimeoutByGa.get(dest) || 0) + 1);
            }
            if (!dest) {
                this.log.error(
                    `KNX gateway did not ACK TUNNELING_REQUEST after retries (seqCounter=${seq}). Transport/network issue: gateway unreachable or tunnel dropped.`,
                );
                return;
            }
            for (const id of this.gaList.getIdsByGa(dest)) {
                const gaData = this.gaList.getDataById(id);
                const hint = gaData?.native?.linkedState
                    ? ` Direct Link aktiv. Empfehlung: linkedStateDebounce für ${dest} erhöhen.`
                    : "";
                this.log.error(
                    `KNX gateway did not ACK TUNNELING_REQUEST for GA ${dest} (${id}) seqCounter=${seq}. Transport/network issue: gateway unreachable, tunnel dropped, or busload too high. Frame was NOT delivered.${hint}`,
                );
            }
        });

        // Event: indication (replaces 'event' handler)
        this.knxConnection.on(KNXClientEvents.indication, (packet, echoed) => {
            if (!this.autoreaddone && !echoed) {
                this.log.info(`received data although connection process not completed - skipped`);
                return;
            }

            loadMeasurement.logBusEvent();

            const cemi = packet.cEMIMessage;
            const src = cemi.srcAddress.toString();
            const dest = cemi.dstAddress.toString();
            const npdu = cemi.npdu;
            const rawData = npdu.dataValue;

            // Determine event type
            let evt;
            if (npdu.isGroupWrite) {
                evt = "GroupValue_Write";
            } else if (npdu.isGroupResponse) {
                evt = "GroupValue_Response";
            } else if (npdu.isGroupRead) {
                evt = "GroupValue_Read";
            } else {
                return;
            }

            // Some checks
            if (dest === "0/0/0" || tools.isDeviceAddress(dest)) {
                return;
            }
            if (!this.config.noWarnUnknownGa && !this.gaList.getIdsByGa(dest).length) {
                const hex = rawData ? Buffer.from(rawData).toString("hex") : "";
                this.log.warn(
                    `Ignoring ${evt} from ${src} for GA ${dest} (not in ETS project). data=[${hex}]. Reimport ETS project to add this GA, or enable 'suppress unknown GA warnings'.`,
                );
                return;
            }

            for (const id of this.gaList.getIdsByGa(dest)) {
                const data = this.gaList.getDataById(id);
                const dptConfig = this.gaList.getDpById(id);

                if (id === undefined || data === undefined) {
                    this.log.error(`Invalid data for GA ${dest} id ${id} data ${data}`);
                    continue;
                }

                // We do this for both incoming telegrams AND our own echoed messages.
                let convertedVal;
                if (rawData && (evt === "GroupValue_Write" || evt === "GroupValue_Response")) {
                    convertedVal = this.decodeValue(dest, rawData, dptConfig, data.native.dpt);
                }

                switch (evt) {
                    case "GroupValue_Read": {
                        // If we echoed a GroupValue_Read to the bus, we do not want to respond to ourselves.
                        if (echoed) {
                            break;
                        }

                        // Direct Link: Respond with linked foreign state value
                        if (data.native.linkedState) {
                            this.getForeignState(data.native.linkedState, (fErr, fState) => {
                                if (fErr || !fState || fState.val == null) {
                                    return;
                                }
                                // respond with the same value a linked write would send
                                let respondVal = fState.val;
                                if (data.native.linkedStateConvert) {
                                    try {
                                        respondVal = new Function("value", `return ${data.native.linkedStateConvert}`)(
                                            respondVal,
                                        );
                                    } catch (e) {
                                        this.log.warn(`Direct Link respond convert error for ${dest}: ${e.message}`);
                                        return;
                                    }
                                }
                                if (
                                    !this.sendValue(
                                        "respond",
                                        dest,
                                        respondVal,
                                        data.native.dpt,
                                        `Direct Link response ${data.native.linkedState}`,
                                    )
                                ) {
                                    this.log.debug(`Direct Link: Read ${dest} → ${tools.formatValue(respondVal)}`);
                                }
                            });
                            break;
                        }

                        const readCb = (err, state) => {
                            if (state) {
                                this.log.debug(`Inbound GroupValue_Read from ${src} GA ${dest} to ${id}`);
                                if (this.gaList.getDataById(id).native.answer_groupValueResponse) {
                                    const respondDpt = this.gaList.getDataById(id).native.dpt;
                                    let stateval = state.val;
                                    // string DPTs are stored verbatim, other values may be stored as JSON text
                                    if (!tools.isStringDPT(respondDpt)) {
                                        try {
                                            stateval = JSON.parse(state.val);
                                        } catch {
                                            /* keep the stored value */
                                        }
                                    }
                                    if (!this.sendValue("respond", dest, stateval, respondDpt, `Response ${id}`)) {
                                        this.log.debug(
                                            `responding to ${dest} with value ${state.val} (queue: ${this.knxConnection.commandQueue?.length || 0})`,
                                        );
                                    }
                                }
                            }
                        };
                        if (this.isForeign) {
                            this.getForeignState(id, readCb);
                        } else {
                            this.getState(id, readCb);
                        }
                        break;
                    }

                    case "GroupValue_Response":
                    case "GroupValue_Write":
                        // Why we handle echoed = true here:
                        // When a user writes via ioBroker, we send the value to KNX. If successful, we receive it right
                        // back as an echoed indication. We use this echo to immediately set the ioBroker state to ack: true.
                        // We do this synchronously without calling getState() to save immense load on the database,
                        // as ioBroker internally optimizes redundant updates automatically.
                        if (this.isForeign) {
                            this.setForeignState(id, { val: convertedVal, ack: true });
                        } else {
                            this.setState(id, { val: convertedVal, ack: true });
                        }

                        // Direct Link: Forward KNX value to linked foreign state
                        if (!echoed && data.native.linkedState) {
                            this.setForeignState(data.native.linkedState, {
                                val: convertedVal,
                                ack: true,
                            });
                            this.log.debug(`Direct Link: ${dest} → ${data.native.linkedState}=${convertedVal}`);
                        }

                        // KNX Compat Mode: Also update linked act-GA when status-GA changes
                        if (this.config.knxCompatMode && data.native?.actGA) {
                            if (this.isForeign) {
                                this.setForeignState(data.native.actGA, { val: convertedVal, ack: true });
                            } else {
                                this.setState(data.native.actGA, { val: convertedVal, ack: true });
                            }
                        }

                        if (echoed) {
                            this.log.debug(
                                `Local echo (queued, NOT bus delivery confirmation) for GA ${dest} to Object ${id} value: ${convertedVal} dpt: ${data.native.dpt}`,
                            );
                        } else {
                            this.log.debug(
                                `Inbound ${evt} from ${src} GA ${dest} to Object ${id} value: ${convertedVal} dpt: ${data.native.dpt}`,
                            );
                        }
                        break;

                    default:
                        this.log.debug(`received unhandled event ${evt} ${src} ${dest} ${convertedVal}`);
                }
            }
        });

        // Start connection
        try {
            this.knxConnection.Connect();
        } catch (e) {
            if (e.message === "No client socket defined") {
                this.log.error(
                    `Connect failed: KNX client socket was not created. Check that the configured network interface (${this.config.localInterface || "auto"}) is available and the protocol (${this.config.hostProtocol || "TunnelUDP"}) is correct.`,
                );
            } else {
                this.log.error(`Connect failed: ${e.message}`);
            }
        }
    }

    countObjectsNotification(cnt_withDPT) {
        this.getObjectList(
            {
                startkey: this.mynamespace,
                endkey: `${this.mynamespace}\u9999`,
            },
            (e, result) => {
                if (result) {
                    this.log.info(
                        `Found ${cnt_withDPT} valid KNX objects of ${result.rows.length} objects in this adapter.`,
                    );
                }
            },
        );
    }

    /**
     * KNX Compat Mode: Create status links between act and status GAs
     * Uses the same regex/similarity settings as alias creation
     */
    async createStatusLinks() {
        this.log.info("KNX Compatibility Mode: Creating status links...");
        const regexPattern = this.config.aliasRegexp || "status|state";
        const minSimilarity = this.config.aliasSimilarity || 0.9;
        let count = 0;

        // Get all state IDs from gaList
        const allIds = [];
        for (const id of this.gaList) {
            allIds.push(id);
        }

        for (const statusId of allIds) {
            // Check if this is a status GA
            const statusRegex = new RegExp(regexPattern, "gi");
            if (!statusRegex.test(statusId)) {
                continue;
            } // Only process status GAs

            // Find best matching act-GA
            const statusBaseName = statusId.replace(new RegExp(regexPattern, "gi"), "");
            let bestMatch = null;
            let bestSimilarity = 0;

            for (const candidateId of allIds) {
                if (candidateId === statusId) {
                    continue;
                }
                // Skip if candidate is also a status GA
                const candidateRegex = new RegExp(regexPattern, "gi");
                if (candidateRegex.test(candidateId)) {
                    continue;
                }

                // Compare similarity on the differing part only (same metric as alias generation)
                const candidateBase = projectImport.unify(candidateId, true);
                const statusBase = projectImport.unify(statusBaseName, true);
                const sim = projectImport.affixSimilarity(candidateBase, statusBase);

                if (sim > bestSimilarity && sim >= minSimilarity) {
                    bestSimilarity = sim;
                    bestMatch = candidateId;
                }
            }

            if (bestMatch) {
                // Store link in native of both objects
                const statusObj = this.gaList.getDataById(statusId);
                const actObj = this.gaList.getDataById(bestMatch);

                if (statusObj && actObj) {
                    // Update status object: read-only, receives values from bus
                    statusObj.native.actGA = bestMatch;
                    statusObj.common.read = true;
                    statusObj.common.write = false;
                    if (this.isForeign) {
                        await this.extendForeignObjectAsync(statusId, {
                            native: { actGA: bestMatch },
                            common: { read: true, write: false },
                        });
                    } else {
                        await this.extendObjectAsync(statusId, {
                            native: { actGA: bestMatch },
                            common: { read: true, write: false },
                        });
                    }

                    // Update act object: write-only, reads come from status GA
                    actObj.native.statusGA = statusId;
                    actObj.common.read = false;
                    actObj.common.write = true;
                    if (this.isForeign) {
                        await this.extendForeignObjectAsync(bestMatch, {
                            native: { statusGA: statusId },
                            common: { read: false, write: true },
                        });
                    } else {
                        await this.extendObjectAsync(bestMatch, {
                            native: { statusGA: statusId },
                            common: { read: false, write: true },
                        });
                    }

                    count++;
                    this.log.debug(`KNX Compat: Linked ${bestMatch} <-> ${statusId}`);
                }
            }
        }
        this.log.info(`KNX Compatibility Mode: Created ${count} status links`);
    }

    main(startKnxConnection) {
        if (!this.config.gwip) {
            this.log.warn("Gateway IP is missing please enter Gateway IP in the instance settings.");
            startKnxConnection = false;
        } else {
            this.log.info(
                `Connecting to knx gateway: ${this.config.gwip}:${this.config.gwipport} device name: ${
                    this.config.deviceName
                } with physical adr: ${this.config.eibadr} minimum send delay: ${this.effectiveSendInterval} ms` +
                    ` debug level: ${this.log.level}`,
            );
        }

        this.connected = false;
        this.setState("info.connection", this.connected, true);
        this.interval1 = setInterval(() => {
            const busload = loadMeasurement.cyclic();
            this.setState("info.busload", busload, true);
            this.setState("info.messagecount", loadMeasurement.gettelegramCount(), true);
        }, loadMeasurement.intervalTime);

        // fill gaList from iobroker objects
        this.getObjectView(
            "system",
            "state",
            {
                startkey: `${this.mynamespace}.`,
                endkey: `${this.mynamespace}.\u9999`,
                include_docs: true,
            },
            async (err, res) => {
                if (err) {
                    this.log.error(`Cannot get objects: ${err}`);
                } else if (res) {
                    for (let i = res.rows.length - 1; i >= 0; i--) {
                        const id = res.rows[i].id;
                        const value = res.rows[i].value;
                        if (
                            value &&
                            value.native &&
                            value.native.address != undefined &&
                            value.native.address.match(/\d*\/\d*\/\d*/) &&
                            value.native.dpt
                        ) {
                            // fix unresolvable subtypes from older imports (e.g. DPT5.000)
                            value.native.dpt = tools.resolveDpt(value.native.dpt).dpt;
                            // add only elements from tree that are knx objects, identified by a group adress
                            this.gaList.set(id, value.native.address, res.rows[i].value);
                            if (this.gaList.getIdsByGa(value.native.address).length > 1) {
                                const ids = this.gaList.getIdsByGa(value.native.address);
                                this.log.warn(
                                    `GA ${value.native.address} is used by multiple objects: ${ids.join(", ")}. Delete duplicates to avoid conflicts.`,
                                );
                            }
                        } else if (!id.startsWith(`${this.mynamespace}.info.`)) {
                            const missing = [];
                            if (!value?.native?.address) {
                                missing.push("native.address");
                            }
                            if (!value?.native?.dpt) {
                                missing.push("native.dpt");
                            }
                            this.log.warn(
                                `Skipping ${id}: missing ${missing.join(" and ") || "valid GA format"}. Delete or reconfigure this object.`,
                            );
                        }
                    }

                    // KNX Compat Mode: Create status links if enabled
                    if (this.config.knxCompatMode) {
                        this.createStatusLinks().catch(e => {
                            this.log.error(`Error creating status links: ${e}`);
                        });
                    }

                    // Direct Link: Subscribe to linked foreign states
                    for (const key of this.gaList) {
                        const data = this.gaList.getDataById(key);
                        if (data.native.linkedState) {
                            try {
                                await this.subscribeForeignStatesAsync(data.native.linkedState);
                                this.linkedStateMap[data.native.linkedState] = key;
                            } catch {
                                this.log.warn(`Direct Link: ${data.native.linkedState} does not exist`);
                            }
                        }
                    }
                    if (Object.keys(this.linkedStateMap).length) {
                        this.log.info(
                            `Direct Link: ${Object.keys(this.linkedStateMap).length} linked states subscribed`,
                        );
                    }

                    if (startKnxConnection) {
                        try {
                            this.startKnxStack();
                        } catch (e) {
                            if (e.toString().indexOf("not found or has no useful IPv4 address!") !== -1) {
                                // ipaddr: the address has neither IPv6 nor IPv4 format ??
                                // only handle certain exceptions
                                this.log.error(`Cannot start KNX Stack ${e}`);
                            } else {
                                throw e;
                            }
                        }
                    }
                }
            },
        );
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode (loaded as module by ioBroker)
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    module.exports = options => new openknx(options);
} else {
    // Started directly from command line
    new openknx();
}
