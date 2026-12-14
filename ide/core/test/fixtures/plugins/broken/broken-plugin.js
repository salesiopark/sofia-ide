// A test plugin that fails when it is loaded: the IDE must start without it and say why.
'use strict';

throw new Error('고장 난 플러그인입니다');