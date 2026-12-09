/**
* Copyright © 2019 contains code contributed by Orange SA, authors: Denis Barbaron - Licensed under the Apache license 2.0
**/

var util = require('util')
var net = require('net')
var cp = require('child_process')

var syrup = require('@devicefarmer/stf-syrup')
var Promise = require('bluebird')

var logger = require('../../../util/logger')
var grouputil = require('../../../util/grouputil')
var streamutil = require('../../../util/streamutil')
var wire = require('../../../wire')
var wireutil = require('../../../wire/util')
var lifecycle = require('../../../util/lifecycle')

module.exports = syrup.serial()
  .dependency(require('../support/adb'))
  .dependency(require('../support/router'))
  .dependency(require('../support/push'))
  .dependency(require('./group'))
  .dependency(require('./solo'))
  .dependency(require('./util/urlformat'))
  .define(function(options, adb, router, push, group, solo, urlformat) {
    var log = logger.createLogger('device:plugins:connect')
    var plugin = Object.create(null)
    var activeServer = null
    var activeNativeTarget = null
    var activeConnections = []
    var connectMode = options.connectMode || 'bridge'
    var nativeAdbBin = options.nativeAdbBin || 'adb'
    var nativeAdbPort = options.nativeAdbPort || 5555
    var nativeAdbInterface = options.nativeAdbInterface || 'wlan0'
    var nativeAdbListenHost = options.nativeAdbListenHost || '127.0.0.1'
    var nativeAdbTimeout = 20000

    if (connectMode !== 'bridge' && connectMode !== 'native') {
      throw new Error(util.format(
        'Unsupported remote ADB connect mode "%s"', connectMode))
    }

    plugin.port = options.connectPort
    plugin.url = urlformat(options.connectUrlPattern, plugin.port)

    function validateInterfaceName(iface) {
      if (!/^[A-Za-z0-9_.:-]+$/.test(iface)) {
        throw new Error(util.format(
          'Invalid native ADB interface name "%s"', iface))
      }

      return iface
    }

    function readShell(command) {
      return adb.shell(options.serial, command)
        .then(streamutil.readAll)
        .then(function(output) {
          return output.toString()
        })
    }

    function isUsableIpv4(ip) {
      var parts = ip.split('.').map(Number)

      if (parts.length !== 4 || parts.some(function(part) {
        return part < 0 || part > 255 || isNaN(part)
      })) {
        return false
      }

      return ip !== '0.0.0.0' &&
        ip.indexOf('127.') !== 0 &&
        ip.indexOf('169.254.') !== 0
    }

    function parseIpv4(output) {
      var re = /(?:^|\s)inet(?: addr:|\s+)(\d{1,3}(?:\.\d{1,3}){3})/g
      var match = null

      while ((match = re.exec(output))) {
        if (isUsableIpv4(match[1])) {
          return match[1]
        }
      }

      return null
    }

    function discoverNativeAdbHost() {
      var serialParts = /^(.+):(\d+)$/.exec(options.serial)

      if (serialParts && Number(serialParts[2]) === nativeAdbPort) {
        return Promise.resolve(serialParts[1])
      }

      var iface = validateInterfaceName(nativeAdbInterface)
      var interfaceCommand = util.format(
        'ip -f inet addr show %s 2>/dev/null || ifconfig %s 2>/dev/null'
      , iface
      , iface
      )

      return readShell(interfaceCommand)
        .then(function(output) {
          var ip = parseIpv4(output)

          if (ip) {
            return ip
          }

          log.warn(
            'Unable to find IPv4 address on "%s", trying all interfaces'
          , iface
          )

          return readShell(
              'ip -f inet addr show 2>/dev/null || ifconfig 2>/dev/null')
            .then(function(fallbackOutput) {
              ip = parseIpv4(fallbackOutput)

              if (!ip) {
                throw new Error('Unable to discover a usable device IPv4 address')
              }

              return ip
            })
        })
    }

    function runNativeAdb(args) {
      return new Promise(function(resolve, reject) {
        var stdout = []
        var stderr = []
        var settled = false
        var proc = null
        var timer = null

        function finish(err, result) {
          if (settled) {
            return
          }

          settled = true
          clearTimeout(timer)

          if (err) {
            reject(err)
          }
          else {
            resolve(result)
          }
        }

        try {
          proc = cp.spawn(nativeAdbBin, args)
        }
        catch (err) {
          finish(err)
          return
        }

        timer = setTimeout(function() {
          proc.kill('SIGTERM')
          finish(new Error(util.format(
            'Native ADB command timed out: %s %s'
          , nativeAdbBin
          , args.join(' ')
          )))
        }, nativeAdbTimeout)

        proc.stdout.on('data', function(chunk) {
          stdout.push(chunk)
        })

        proc.stderr.on('data', function(chunk) {
          stderr.push(chunk)
        })

        proc.on('error', finish)
        proc.on('close', function(code) {
          var out = Buffer.concat(stdout).toString()
          var err = Buffer.concat(stderr).toString()

          if (code === 0) {
            finish(null, {
              stdout: out
            , stderr: err
            })
          }
          else {
            finish(new Error(util.format(
              'Native ADB command failed (%s %s): %s%s'
            , nativeAdbBin
            , args.join(' ')
            , err
            , out
            )))
          }
        })
      })
    }

    function enableTcpipViaAdbkit() {
      if (typeof adb.client.getDevice(options.serial).tcpip !== 'function') {
        return Promise.reject(new Error(
          'Current adbkit version does not support device.tcpip()'))
      }

      return adb.client.getDevice(options.serial).tcpip(nativeAdbPort)
    }

    function enableNativeTcpip() {
      return enableTcpipViaAdbkit()
        .catch(function(err) {
          log.warn(
            'adbkit tcpip failed, falling back to native adb binary: %s'
          , err.message
          )

          return runNativeAdb([
              '-H'
            , options.adbHost || '127.0.0.1'
            , '-P'
            , String(options.adbPort || 5037)
            , '-s'
            , options.serial
            , 'tcpip'
            , String(nativeAdbPort)
            ])
        })
    }

    function testNativeAdbPort(host, timeout) {
      return new Promise(function(resolve, reject) {
        var socket = net.connect({
          host: host
        , port: nativeAdbPort
        })
        var settled = false
        var timer = setTimeout(function() {
          finish(new Error(util.format(
            'Timed out connecting to native ADB at %s:%d'
          , host
          , nativeAdbPort
          )))
        }, timeout || 2000)

        function finish(err) {
          if (settled) {
            return
          }

          settled = true
          clearTimeout(timer)
          socket.removeAllListeners('connect')
          socket.removeAllListeners('error')

          if (err) {
            socket.destroy()
            reject(err)
          }
          else {
            socket.end()
            resolve()
          }
        }

        socket.once('connect', function() {
          finish()
        })

        socket.once('error', finish)
      })
    }

    function waitForNativeAdb(host) {
      var deadline = Date.now() + nativeAdbTimeout

      function tryConnect() {
        return testNativeAdbPort(host, 1500)
          .catch(function(err) {
            if (Date.now() >= deadline) {
              throw new Error(util.format(
                'Native ADB at %s:%d did not become reachable: %s'
              , host
              , nativeAdbPort
              , err.message
              ))
            }

            return Promise.delay(500)
              .then(tryConnect)
          })
      }

      return tryConnect()
    }

    function ensureNativeAdbd(host) {
      return testNativeAdbPort(host, 1000)
        .then(function() {
          log.info(
            'Native ADB already reachable at %s:%d'
          , host
          , nativeAdbPort
          )
        })
        .catch(function() {
          return readShell('getprop service.adb.tcp.port')
            .then(function(value) {
              // Do not repeatedly restart adbd when Wi-Fi routing is broken.
              if (Number(value.trim()) === Number(nativeAdbPort)) {
                return
              }

              if (options.serial.indexOf(':') !== -1 ||
                  /_adb-tls-connect\._tcp/.test(options.serial)) {
                throw new Error('Automatic TCP ADB setup requires a USB device')
              }

              log.info('Automatically enabling TCP ADB on port %d', nativeAdbPort)
              return enableNativeTcpip().timeout(nativeAdbTimeout)
            })
            .then(function() {
              return waitForNativeAdb(host)
            })
        })
    }

    function trackConnection(socket) {
      activeConnections.push(socket)
      socket.on('close', function() {
        var index = activeConnections.indexOf(socket)

        if (index !== -1) {
          activeConnections.splice(index, 1)
        }
      })

      return socket
    }

    function destroyActiveConnections() {
      activeConnections.slice().forEach(function(socket) {
        socket.destroy()
      })
      activeConnections = []
    }

    function createNativeRelay(targetHost) {
      return net.createServer(function(client) {
        var target = trackConnection(net.connect({
          host: targetHost
        , port: nativeAdbPort
        }))
        var lastActivity = 0
        var clientName = util.format(
          '%s:%s', client.remoteAddress, client.remotePort)

        trackConnection(client)

        function keepalive() {
          var now = Date.now()

          if (now - lastActivity > 5000) {
            lastActivity = now
            group.keepalive()
          }
        }

        function closeBoth(err) {
          if (err) {
            log.warn(
              'Native remote ADB connection error for "%s": %s'
            , clientName
            , err.message
            )
          }

          client.destroy()
          target.destroy()
        }

        log.info(
          'New native remote ADB connection from %s to %s:%d'
        , clientName
        , targetHost
        , nativeAdbPort
        )

        client.on('data', keepalive)
        target.on('data', keepalive)
        client.on('error', closeBoth)
        target.on('error', closeBoth)
        client.on('close', function() {
          target.destroy()
        })
        target.on('close', function() {
          client.destroy()
        })

        client.pipe(target)
        target.pipe(client)
      })
    }

    function startNativeRelay(host) {
      return new Promise(function(resolve, reject) {
        var server = createNativeRelay(host)

        server.on('listening', function() {
          activeServer = server
          activeNativeTarget = util.format('%s:%d', host, nativeAdbPort)
          lifecycle.share('Native Remote ADB', activeServer)
          resolve(plugin.url)
        })

        server.on('error', reject)

        log.info(
          'Listening for native remote ADB on %s:%d -> %s:%d'
        , nativeAdbListenHost
        , plugin.port
        , host
        , nativeAdbPort
        )
        server.listen(plugin.port, nativeAdbListenHost)
      })
    }

    function startBridge() {
      return new Promise(function(resolve, reject) {
        if (plugin.isRunning()) {
          return resolve(plugin.url)
        }

        var server = adb.createTcpUsbBridge(options.serial, {
          auth: function(key) {
            var resolver = Promise.defer()

            function notify() {
              group.get()
                .then(function(currentGroup) {
                  push.send([
                    solo.channel
                  , wireutil.envelope(new wire.JoinGroupByAdbFingerprintMessage(
                      options.serial
                    , key.fingerprint
                    , key.comment
                    , currentGroup.group
                    ))
                  ])
                })
                .catch(grouputil.NoGroupError, function() {
                  push.send([
                    solo.channel
                  , wireutil.envelope(new wire.JoinGroupByAdbFingerprintMessage(
                      options.serial
                    , key.fingerprint
                    , key.comment
                    ))
                  ])
                })
            }

            function joinListener(group, identifier) {
              if (identifier !== key.fingerprint) {
                resolver.reject(new Error('Somebody else took the device'))
              }
            }

            function autojoinListener(identifier, joined) {
              if (identifier === key.fingerprint) {
                if (joined) {
                  resolver.resolve()
                }
                else {
                  resolver.reject(new Error('Device is already in use'))
                }
              }
            }

            group.on('join', joinListener)
            group.on('autojoin', autojoinListener)
            router.on(wire.AdbKeysUpdatedMessage, notify)

            notify()

            return resolver.promise
              .timeout(120000)
              .finally(function() {
                group.removeListener('join', joinListener)
                group.removeListener('autojoin', autojoinListener)
                router.removeListener(wire.AdbKeysUpdatedMessage, notify)
              })
          }
        })

        server.on('listening', function() {
          resolve(plugin.url)
        })

        server.on('connection', function(conn) {
          log.info('New remote ADB connection from %s', conn.remoteAddress)
          conn.on('userActivity', function() {
            group.keepalive()
          })
        })

        server.on('error', reject)

        log.info(util.format('Listening on port %d', plugin.port))
        server.listen(plugin.port)

        activeServer = server
        lifecycle.share('Remote ADB', activeServer)
      })
    }

    function startNative() {
      if (plugin.isRunning()) {
        return Promise.resolve(plugin.url)
      }

      return discoverNativeAdbHost()
        .then(function(host) {
          return ensureNativeAdbd(host)
            .then(function() {
              return startNativeRelay(host)
            })
        })
    }

    plugin.start = function() {
      if (connectMode === 'native') {
        return startNative()
      }

      return startBridge()
    }

    plugin.stop = Promise.method(function() {
      if (plugin.isRunning()) {
        var server = activeServer
        activeServer = null
        activeNativeTarget = null
        destroyActiveConnections()

        if (server.close) {
          server.close()
        }

        if (server.end) {
          server.end()
        }
      }
    })

    plugin.end = Promise.method(function() {
      if (plugin.isRunning()) {
        destroyActiveConnections()

        if (activeServer.end) {
          activeServer.end()
        }
        else if (activeServer.close) {
          activeServer.close()
        }
      }
    })

    plugin.isRunning = function() {
      return !!activeServer
    }

    lifecycle.observe(plugin.stop)
    group.on('leave', plugin.stop)

    router
      .on(wire.ConnectStartMessage, function(channel) {
        var reply = wireutil.reply(options.serial)
        plugin.start()
          .then(function(url) {
            push.send([
              channel
            , reply.okay(url)
            ])

            // Update DB
            push.send([
              channel
            , wireutil.envelope(new wire.ConnectStartedMessage(
                options.serial
              , url
              ))
            ])
            log.important('Remote Connect Started for device "%s" at "%s"', options.serial, url)
            if (activeNativeTarget) {
              log.important(
                'Native Remote ADB relay for device "%s" targets "%s"'
              , options.serial
              , activeNativeTarget
              )
            }
          })
          .catch(function(err) {
            log.error('Unable to start remote connect service', err.stack)
            push.send([
              channel
            , reply.fail(err.message)
            ])
          })
      })
      .on(wire.ConnectStopMessage, function(channel) {
        var reply = wireutil.reply(options.serial)
        plugin.stop()
          .then(function() {
            push.send([
              channel
            , reply.okay()
            ])
            // Update DB
            push.send([
              channel
            , wireutil.envelope(new wire.ConnectStoppedMessage(
                options.serial
              ))
            ])
            log.important('Remote Connect Stopped for device "%s"', options.serial)
          })
          .catch(function(err) {
            log.error('Failed to stop connect service', err.stack)
            push.send([
              channel
            , reply.fail(err.message)
            ])
          })
      })

    return(plugin)
  })
