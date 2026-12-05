// This entry is built only into tests/inbox-remove/.build, never production out/.
import '../../src/main/index'
import * as productStore from '../../src/main/store'
import * as productEngine from '../../src/main/engine'
import * as productNotify from '../../src/main/notify'
export { productStore, productEngine, productNotify }
