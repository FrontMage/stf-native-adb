module.exports = function RemoteDebugCtrl($scope, gettext) {
  var remoteConnectPending = false
  var stopWatchingControl

  function updateState(state, command, error) {
    // Transaction callbacks may run during an Angular digest.
    $scope.$evalAsync(function() {
      $scope.remoteDebugState = state
      $scope.debugCommand = command || ''
      $scope.remoteDebugError = error || null
    })
  }

  function startRemoteConnect() {
    if (!$scope.control || remoteConnectPending) {
      return
    }

    remoteConnectPending = true
    updateState('starting')

    $scope.control.startRemoteConnect()
      .then(function(result) {
        var url = result && result.lastData

        if (!url) {
          throw new Error(gettext('Remote ADB URL was not returned'))
        }

        remoteConnectPending = false
        updateState('ready', 'adb connect ' + url)
      })
      .catch(function(err) {
        remoteConnectPending = false
        updateState(
          'error'
        , null
        , err && err.message || gettext('Unable to start remote ADB')
        )
      })
  }

  $scope.remoteDebugState = 'starting'
  $scope.retryRemoteConnect = startRemoteConnect

  stopWatchingControl = $scope.$watch('control', function(control) {
    if (control) {
      stopWatchingControl()
      stopWatchingControl = null
      startRemoteConnect()
    }
  })

  $scope.$on('$destroy', function() {
    if (stopWatchingControl) {
      stopWatchingControl()
    }
  })

  $scope.$watch('platform', function(newValue) {
    if (newValue === 'native') {
      $scope.remoteDebugTooltip =
        gettext('Run the following on your command line to debug the device from your IDE')
    } else {
      $scope.remoteDebugTooltip =
        gettext('Run the following on your command line to debug the device from your Browser')
    }

  })

}
