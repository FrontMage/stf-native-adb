describe('RemoteDebugCtrl', function() {

  beforeEach(angular.mock.module(require('./').name))

  var scope, ctrl, deferred, control

  beforeEach(inject(function($rootScope, $controller, $q) {
    scope = $rootScope.$new()
    deferred = $q.defer()
    control = {
      startRemoteConnect: jasmine.createSpy('startRemoteConnect')
        .and.returnValue(deferred.promise)
    }
    scope.control = control
    ctrl = $controller('RemoteDebugCtrl', {$scope: scope})
  }))

  it('should show the adb command when the transaction resolves in a digest', function() {
    scope.$digest()
    deferred.resolve({lastData: '192.0.2.1:5003'})
    scope.$digest()

    expect(control.startRemoteConnect.calls.count()).toBe(1)
    expect(scope.remoteDebugState).toBe('ready')
    expect(scope.debugCommand).toBe('adb connect 192.0.2.1:5003')
    expect(scope.remoteDebugError).toBeNull()
  })

  it('should wait until the control service is available', inject(function(
    $rootScope
  , $controller
  , $q
  ) {
    var delayedScope = $rootScope.$new()
    var delayedControl = {
      startRemoteConnect: jasmine.createSpy('delayedStartRemoteConnect')
        .and.returnValue($q.when({lastData: '192.0.2.1:5003'}))
    }

    $controller('RemoteDebugCtrl', {$scope: delayedScope})
    delayedScope.$digest()
    expect(delayedControl.startRemoteConnect).not.toHaveBeenCalled()

    delayedScope.control = delayedControl
    delayedScope.$digest()
    expect(delayedControl.startRemoteConnect.calls.count()).toBe(1)
  }))

  it('should report a missing remote adb url', function() {
    scope.$digest()
    deferred.resolve({lastData: null})
    scope.$digest()

    expect(scope.remoteDebugState).toBe('error')
    expect(scope.remoteDebugError).toBe('Remote ADB URL was not returned')
  })

  it('should expose errors and allow retrying', inject(function($q) {
    scope.$digest()
    deferred.reject(new Error('relay failed'))
    scope.$digest()

    expect(scope.remoteDebugState).toBe('error')
    expect(scope.remoteDebugError).toBe('relay failed')

    control.startRemoteConnect.and.returnValue(
      $q.when({lastData: '192.0.2.1:5003'})
    )
    scope.retryRemoteConnect()
    scope.$digest()

    expect(control.startRemoteConnect.calls.count()).toBe(2)
    expect(scope.remoteDebugState).toBe('ready')
    expect(scope.debugCommand).toBe('adb connect 192.0.2.1:5003')
  }))

})
