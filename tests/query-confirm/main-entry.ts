// 仅测试目录构建；引入的生产入口、IPC、preload、renderer 均保持原实现。
import '../../src/main/index'
import * as productStore from '../../src/main/store'
import * as productEngine from '../../src/main/engine'
import * as productServices from '../../src/main/services'
import * as productTypes from '../../src/shared/types'
export { productStore, productEngine, productServices, productTypes }
